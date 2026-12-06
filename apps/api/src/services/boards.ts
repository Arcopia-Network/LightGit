/**
 * Project boards (kanban).
 *
 * Boards belong to a repository (or an organization). Cards reference an
 * issue / pull request, or carry a plain note. Positions are floats so a card
 * can be dropped between two others with a single write (`midPosition`);
 * columns are renormalised when precision runs out.
 *
 * Automation: column `kind` drives state changes in both directions:
 *   - moving a card into a "done" column closes its issue, moving it out of
 *     "done" reopens it
 *   - closing an issue moves its cards to the board's "done" column, reopening
 *     moves them back to the first "todo" column
 */
import type { FastifyRequest } from 'fastify';
import type { BoardCard, BoardColumn, ProjectBoard } from '@lightgit/db';
import { AppError, midPosition } from '@lightgit/shared';
import type { AppContext } from '../context.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';
import type { RepoWithOwner } from './repos.js';

export const COLUMN_KINDS = ['backlog', 'todo', 'in_progress', 'review', 'done', 'custom'] as const;
export type ColumnKind = (typeof COLUMN_KINDS)[number];

const TEMPLATES: Record<string, Array<{ title: string; kind: ColumnKind }>> = {
  basic_kanban: [
    { title: 'To do', kind: 'todo' },
    { title: 'In progress', kind: 'in_progress' },
    { title: 'Done', kind: 'done' },
  ],
  bugs_triage: [
    { title: 'Needs triage', kind: 'backlog' },
    { title: 'High priority', kind: 'todo' },
    { title: 'Low priority', kind: 'todo' },
    { title: 'Closed', kind: 'done' },
  ],
  none: [],
};

export type BoardWithColumns = ProjectBoard & { columns: Array<BoardColumn & { cards: BoardCard[] }> };

export class BoardService {
  private readonly logger: AppLogger;

  constructor(private readonly ctx: AppContext) {
    this.logger = moduleLogger(ctx.logger, 'boards');
  }

  async getBoard(repoId: string, id: string): Promise<BoardWithColumns> {
    const board = await this.ctx.prisma.projectBoard.findFirst({
      where: { id, repoId },
      include: { columns: { orderBy: { position: 'asc' }, include: { cards: { orderBy: { position: 'asc' } } } } },
    });
    if (!board) throw AppError.notFound('Board not found');
    return board;
  }

  async create(repo: RepoWithOwner, input: { title: string; description: string; template: string }, req: FastifyRequest): Promise<BoardWithColumns> {
    const template = TEMPLATES[input.template];
    if (!template) throw AppError.unprocessable(`Unknown board template "${input.template}"`);
    const count = await this.ctx.prisma.projectBoard.count({ where: { repoId: repo.id } });
    const board = await this.ctx.prisma.projectBoard.create({
      data: {
        repoId: repo.id,
        title: input.title,
        description: input.description,
        template: input.template,
        position: count,
        creatorId: req.user?.id ?? null,
        columns: { create: template.map((c, i) => ({ title: c.title, kind: c.kind, position: (i + 1) * 65536 })) },
      },
    });
    this.logger.info({ repo: `${repo.owner.username}/${repo.name}`, board: board.title, template: input.template }, 'board created');
    return this.getBoard(repo.id, board.id);
  }

  /* ------------------------------- columns ------------------------------ */

  async addColumn(board: ProjectBoard, input: { title: string; kind: ColumnKind; wipLimit: number; after?: string | null | undefined }): Promise<BoardColumn> {
    const cols = await this.ctx.prisma.boardColumn.findMany({ where: { boardId: board.id }, orderBy: { position: 'asc' } });
    const position = this.positionAfter(cols, input.after ?? (cols[cols.length - 1]?.id ?? null));
    return this.ctx.prisma.boardColumn.create({ data: { boardId: board.id, title: input.title, kind: input.kind, wipLimit: input.wipLimit, position } });
  }

  /** Position for inserting after `afterId` (null = at the start) */
  private positionAfter(items: Array<{ id: string; position: number }>, afterId: string | null): number {
    if (afterId === null) return midPosition(null, items[0]?.position ?? null);
    const idx = items.findIndex((i) => i.id === afterId);
    if (idx < 0) throw AppError.unprocessable('Reference item not found');
    return midPosition(items[idx]!.position, items[idx + 1]?.position ?? null);
  }

  async moveColumn(board: ProjectBoard, columnId: string, afterId: string | null): Promise<void> {
    const cols = (await this.ctx.prisma.boardColumn.findMany({ where: { boardId: board.id }, orderBy: { position: 'asc' } })).filter((c) => c.id !== columnId);
    await this.ctx.prisma.boardColumn.update({ where: { id: columnId }, data: { position: this.positionAfter(cols, afterId) } });
    await this.renormalise('column', board.id);
  }

  /* -------------------------------- cards ------------------------------- */

  async addCard(repo: RepoWithOwner, board: BoardWithColumns, input: { columnId: string; issueIndex?: number | undefined; note?: string | undefined; after?: string | null | undefined }, req: FastifyRequest): Promise<BoardCard> {
    const column = board.columns.find((c) => c.id === input.columnId);
    if (!column) throw AppError.unprocessable('Column not found on this board');
    let issueId: string | null = null;
    if (input.issueIndex !== undefined) {
      const issue = await this.ctx.prisma.issue.findUnique({ where: { repoId_index: { repoId: repo.id, index: input.issueIndex } } });
      if (!issue || issue.deletedAt) throw AppError.unprocessable(`#${input.issueIndex} does not exist`);
      const already = board.columns.some((c) => c.cards.some((card) => card.issueId === issue.id));
      if (already) throw AppError.conflict(`#${input.issueIndex} is already on this board`);
      issueId = issue.id;
    } else if (!input.note?.trim()) {
      throw AppError.unprocessable('A card needs an issue or a note');
    }
    this.assertWip(column, column.cards.length + 1);
    const position = this.positionAfter(column.cards, input.after === undefined ? (column.cards[column.cards.length - 1]?.id ?? null) : input.after);
    const card = await this.ctx.prisma.boardCard.create({ data: { columnId: column.id, issueId, note: input.note ?? '', position, creatorId: req.user?.id ?? null } });
    if (issueId) await this.applyColumnAutomation(repo, column, issueId, req);
    return card;
  }

  private assertWip(column: BoardColumn, newCount: number): void {
    if (column.wipLimit > 0 && newCount > column.wipLimit) {
      throw AppError.unprocessable(`Column "${column.title}" has a work-in-progress limit of ${column.wipLimit}`);
    }
  }

  /** Drag & drop: move a card to a column, after `afterId` (null = top) */
  async moveCard(repo: RepoWithOwner, board: BoardWithColumns, cardId: string, columnId: string, afterId: string | null, req: FastifyRequest): Promise<BoardCard> {
    const fromColumn = board.columns.find((c) => c.cards.some((card) => card.id === cardId));
    const card = fromColumn?.cards.find((c) => c.id === cardId);
    const target = board.columns.find((c) => c.id === columnId);
    if (!card || !fromColumn) throw AppError.notFound('Card not found');
    if (!target) throw AppError.unprocessable('Column not found on this board');
    const siblings = target.cards.filter((c) => c.id !== cardId);
    if (target.id !== fromColumn.id) this.assertWip(target, siblings.length + 1);
    const position = this.positionAfter(siblings, afterId);
    const updated = await this.ctx.prisma.boardCard.update({ where: { id: cardId }, data: { columnId: target.id, position } });
    await this.renormalise('card', target.id);
    if (card.issueId && target.id !== fromColumn.id) {
      await this.ctx.services.issues.event(card.issueId, req.user?.id ?? null, 'moved_column', { board: board.title, from: fromColumn.title, to: target.title });
      await this.applyColumnAutomation(repo, target, card.issueId, req, fromColumn);
    }
    this.logger.debug({ board: board.id, card: cardId, from: fromColumn.title, to: target.title }, 'card moved');
    return updated;
  }

  private async applyColumnAutomation(repo: RepoWithOwner, column: BoardColumn, issueId: string, req: FastifyRequest, from?: BoardColumn): Promise<void> {
    const issue = await this.ctx.prisma.issue.findUnique({ where: { id: issueId } });
    if (!issue || issue.isPull) return;
    if (column.kind === 'done' && issue.state === 'open') {
      await this.ctx.services.issues.setState(repo, issue, 'closed', req.user ?? null, req, { board: column.boardId });
    } else if (from?.kind === 'done' && column.kind !== 'done' && issue.state === 'closed') {
      await this.ctx.services.issues.setState(repo, issue, 'open', req.user ?? null, req, { board: column.boardId });
    }
  }

  /** Issue closed / reopened elsewhere: keep the boards in sync */
  async onIssueStateChange(issueId: string, state: 'open' | 'closed'): Promise<void> {
    const cards = await this.ctx.prisma.boardCard.findMany({ where: { issueId }, include: { column: true } });
    for (const card of cards) {
      const columns = await this.ctx.prisma.boardColumn.findMany({ where: { boardId: card.column.boardId }, orderBy: { position: 'asc' } });
      let target: BoardColumn | undefined;
      if (state === 'closed' && card.column.kind !== 'done') target = columns.find((c) => c.kind === 'done');
      if (state === 'open' && card.column.kind === 'done') target = columns.find((c) => c.kind === 'todo') ?? columns.find((c) => c.kind !== 'done');
      if (!target) continue;
      const last = await this.ctx.prisma.boardCard.findFirst({ where: { columnId: target.id }, orderBy: { position: 'desc' } });
      await this.ctx.prisma.boardCard.update({ where: { id: card.id }, data: { columnId: target.id, position: midPosition(last?.position ?? null, null) } });
    }
  }

  /** Reassign evenly spaced positions when neighbours get too close */
  private async renormalise(kind: 'card' | 'column', parentId: string): Promise<void> {
    const items =
      kind === 'card'
        ? await this.ctx.prisma.boardCard.findMany({ where: { columnId: parentId }, orderBy: { position: 'asc' }, select: { id: true, position: true } })
        : await this.ctx.prisma.boardColumn.findMany({ where: { boardId: parentId }, orderBy: { position: 'asc' }, select: { id: true, position: true } });
    let tight = false;
    for (let i = 1; i < items.length; i += 1) if (items[i]!.position - items[i - 1]!.position < 1e-6) tight = true;
    if (!tight) return;
    for (let i = 0; i < items.length; i += 1) {
      const data = { position: (i + 1) * 65536 };
      if (kind === 'card') await this.ctx.prisma.boardCard.update({ where: { id: items[i]!.id }, data });
      else await this.ctx.prisma.boardColumn.update({ where: { id: items[i]!.id }, data });
    }
    this.logger.debug({ kind, parentId, items: items.length }, 'positions renormalised');
  }
}
