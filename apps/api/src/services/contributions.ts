/**
 * Contribution heatmap: daily aggregates per user (UTC days), so profile pages
 * do not need to scan git history.
 */
import type { AppContext } from '../context.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';

export type ContributionKind = 'commits' | 'issues' | 'pulls' | 'reviews';

export class ContributionService {
  private readonly logger: AppLogger;

  constructor(private readonly ctx: AppContext) {
    this.logger = moduleLogger(ctx.logger, 'contributions');
  }

  static day(d = new Date()): string {
    return d.toISOString().slice(0, 10);
  }

  async record(userId: string, kind: ContributionKind, count = 1, at = new Date()): Promise<void> {
    if (count <= 0) return;
    const day = ContributionService.day(at);
    await this.ctx.prisma.contributionDay.upsert({
      where: { userId_day: { userId, day } },
      create: { userId, day, [kind]: count, total: count },
      update: { [kind]: { increment: count }, total: { increment: count } },
    });
    this.logger.debug({ userId, kind, count, day }, 'contribution recorded');
  }

  /** Days within the configured window, oldest first */
  async heatmap(userId: string, windowMs = this.ctx.config.ui.contribution_window) {
    const since = ContributionService.day(new Date(Date.now() - windowMs));
    const rows = await this.ctx.prisma.contributionDay.findMany({
      where: { userId, day: { gte: since } },
      orderBy: { day: 'asc' },
    });
    const total = rows.reduce((s, r) => s + r.total, 0);
    return {
      from: since,
      to: ContributionService.day(),
      total,
      days: rows.map((r) => ({ day: r.day, total: r.total, commits: r.commits, issues: r.issues, pulls: r.pulls, reviews: r.reviews })),
    };
  }
}
