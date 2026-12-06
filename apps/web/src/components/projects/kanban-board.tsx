'use client';

import { Button, Chip, Form, Input, Label, Popover, TextField, Tooltip, toast } from '@heroui/react';
import { Plus, TrashBin, CircleExclamation, FileText as Note, Grip } from '@gravity-ui/icons';
import NextLink from 'next/link';
import { useTranslations } from 'next-intl';
import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import { DragDropProvider, useDroppable } from '@dnd-kit/react';
import { useSortable } from '@dnd-kit/react/sortable';
import { move } from '@dnd-kit/helpers';
import { CollisionPriority } from '@dnd-kit/abstract';
import { api, errorMessage } from '@/lib/api';
import type { Board, BoardCard } from '@/lib/types';
import { IssueStateIcon } from '@/components/issues/issue-list';
import { LabelChip } from '@/components/issues/label-chip';
import { UserAvatar } from '@/components/ui/user-avatar';
import { Confirm } from '@/components/ui/confirm';

type Items = Record<string, string[]>;

function toItems(board: Board): Items {
  return Object.fromEntries(board.columns.map((c) => [c.id, c.cards.map((card) => card.id)]));
}

function CardView({ owner, repo, card, index, column, canEdit, onRemove }: { owner: string; repo: string; card: BoardCard; index: number; column: string; canEdit: boolean; onRemove: () => void }) {
  // The whole card is the drag handle: drags may start anywhere, including on
  // the title link (a plain click still navigates because no drag activates
  // before the pointer moves 5px / 200ms)
  const { ref, handleRef, isDragging } = useSortable({ id: card.id, index, group: column, type: 'card', accept: 'card', disabled: !canEdit });
  const removeLabel = useTranslations('projects')('deleteCard');
  return (
    <div
      ref={(el) => {
        ref(el);
        handleRef(el);
      }}
      data-dragging={isDragging}
      data-testid="board-card-item"
      data-card-id={card.id}
      className={`group relative rounded-xl border border-separator bg-surface p-3 text-sm shadow-sm transition-[box-shadow,transform] ${canEdit ? 'cursor-grab active:cursor-grabbing' : ''} ${isDragging ? 'z-10 scale-[1.02] shadow-xl ring-2 ring-accent/40' : 'hover:shadow-md'}`}
    >
      {card.issue ? (
        <div className="flex items-start gap-2">
          <IssueStateIcon issue={{ ...card.issue, pull: card.issue.isPull ? { state: card.issue.state, isDraft: false, reviewState: '', head: '', base: '' } : null }} className="mt-0.5 size-4 shrink-0" />
          <div className="min-w-0 flex-1">
            <NextLink href={`/${owner}/${repo}/${card.issue.isPull ? 'pulls' : 'issues'}/${card.issue.number}`} className="font-medium hover:text-accent hover:underline" draggable={false}>
              {card.issue.title}
            </NextLink>
            <div className="mt-0.5 text-xs text-muted">#{card.issue.number}</div>
            {card.issue.labels.length ? (
              <div className="mt-2 flex flex-wrap gap-1">
                {card.issue.labels.map((l) => (
                  <LabelChip key={l.id} label={l} />
                ))}
              </div>
            ) : null}
          </div>
          {card.issue.assignees.length ? (
            <div className="flex -space-x-1.5">
              {card.issue.assignees.slice(0, 2).map((a) => (
                <UserAvatar key={a.id} user={a} px={18} className="ring-2 ring-surface" link={false} />
              ))}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="flex items-start gap-2">
          <Note className="mt-0.5 size-4 shrink-0 text-muted" />
          <p className="whitespace-pre-wrap">{card.note}</p>
        </div>
      )}
      {canEdit ? (
        <button
          type="button"
          aria-label={removeLabel}
          className="absolute right-1.5 top-1.5 hidden rounded-md p-1 text-muted hover:bg-default hover:text-danger group-hover:block"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={onRemove}
        >
          <TrashBin className="size-3.5" />
        </button>
      ) : null}
    </div>
  );
}

function ColumnView({ id, title, count, wipLimit, kind, children, footer }: { id: string; title: string; count: number; wipLimit: number; kind: string; children: ReactNode; footer: ReactNode }) {
  const t = useTranslations('projects');
  const { isDropTarget, ref } = useDroppable({ id, type: 'column', accept: 'card', collisionPriority: CollisionPriority.Low });
  const over = wipLimit > 0 && count > wipLimit;
  return (
    <section
      ref={ref}
      className={`flex max-h-[calc(100dvh-16rem)] w-80 shrink-0 flex-col rounded-2xl border bg-default/40 transition-colors ${isDropTarget ? 'border-accent bg-accent/5' : 'border-separator'}`}
      data-testid="board-column"
      data-column-id={id}
      data-kind={kind}
    >
      <header className="flex items-center gap-2 px-3 pb-2 pt-3">
        <h2 className="text-sm font-semibold">{title}</h2>
        <Chip size="sm" variant="soft" color={over ? 'danger' : 'default'} data-testid="column-count">
          {count}
          {wipLimit ? ` / ${wipLimit}` : ''}
        </Chip>
        {over ? (
          <Tooltip delay={200}>
            <CircleExclamation className="size-4 text-danger" />
            <Tooltip.Content>{t('wipReached')}</Tooltip.Content>
          </Tooltip>
        ) : null}
        {kind !== 'custom' ? <span className="ml-auto text-[10px] uppercase tracking-wide text-muted">{kind}</span> : null}
      </header>
      <div className="flex min-h-24 flex-1 flex-col gap-2 overflow-y-auto px-3 pb-3">{children}</div>
      {footer}
    </section>
  );
}

function AddCard({ onAdd }: { onAdd: (input: { issue?: number; note?: string }) => Promise<void> }) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    const raw = String(d.get('ref') ?? '').trim().replace(/^#/, '');
    const note = String(d.get('note') ?? '').trim();
    setPending(true);
    try {
      await onAdd(raw && /^\d+$/.test(raw) ? { issue: Number(raw) } : { note: note || raw });
      setOpen(false);
    } finally {
      setPending(false);
    }
  };
  return (
    <Popover isOpen={open} onOpenChange={setOpen}>
      <Button size="sm" variant="ghost" className="m-2 justify-start text-muted" data-testid="add-card">
        <Plus className="size-4" />
        {t('addCard')}
      </Button>
      <Popover.Content placement="bottom start" className="w-72">
        <Popover.Dialog aria-label={t('addCard')}>
          <Form onSubmit={submit} className="flex flex-col gap-3">
            <TextField name="ref" autoFocus>
              <Label>{t('issueNumber')}</Label>
              <Input placeholder="#12" inputMode="numeric" />
            </TextField>
            <TextField name="note">
              <Label>{t('note')}</Label>
              <Input />
            </TextField>
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="tertiary" onPress={() => setOpen(false)}>
                {tc('cancel')}
              </Button>
              <Button size="sm" type="submit" isPending={pending}>
                {tc('add')}
              </Button>
            </div>
          </Form>
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}

/**
 * Kanban board. Cards are moved optimistically while dragging (dnd-kit
 * `move`), and the final position is persisted on drop as
 * { columnId, after: <previous card id | null> }. The server applies column
 * automation (e.g. moving to "done" closes the issue) and returns the board,
 * which replaces local state; failures revert the drag.
 */
export function KanbanBoard({ owner, repo, initial, canEdit }: { owner: string; repo: string; initial: Board; canEdit: boolean }) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const [board, setBoard] = useState(initial);
  const [items, setItems] = useState<Items>(() => toItems(initial));
  const snapshot = useRef(items);
  const latest = useRef(items);
  const base = `/repos/${owner}/${repo}/boards/${board.id}`;
  const cards = new Map(board.columns.flatMap((c) => c.cards.map((card) => [card.id, card] as const)));

  const apply = (b: Board) => {
    setBoard(b);
    const next = toItems(b);
    latest.current = next;
    setItems(next);
  };

  const persist = async (cardId: string, next: Items) => {
    const columnId = Object.keys(next).find((col) => next[col]!.includes(cardId));
    if (!columnId) return;
    const list = next[columnId]!;
    const idx = list.indexOf(cardId);
    const after = idx > 0 ? list[idx - 1]! : null;
    try {
      apply(await api.patch<Board>(`${base}/cards/${cardId}/move`, { columnId, after }));
    } catch (err) {
      toast.danger(errorMessage(err));
      latest.current = snapshot.current;
      setItems(snapshot.current);
    }
  };

  const addColumn = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    try {
      apply(await api.post<Board>(`${base}/columns`, { title: String(d.get('title')), wipLimit: Number(d.get('wip') || 0) }));
      e.currentTarget.reset();
    } catch (err) {
      toast.danger(errorMessage(err));
    }
  };

  return (
    <div className="flex flex-col gap-4" data-testid="kanban">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-xl font-semibold">{board.title}</h1>
        {board.description ? <p className="text-sm text-muted">{board.description}</p> : null}
        {canEdit ? <p className="ml-auto flex items-center gap-1 text-xs text-muted"><Grip className="size-3.5" />{t('dragHint')}</p> : null}
      </div>
      <DragDropProvider
        onDragStart={() => {
          snapshot.current = latest.current;
        }}
        onDragOver={(event) => {
          // Optimistic reordering while dragging (pure updater; the ref mirrors the result)
          setItems((current) => {
            const next = move(current, event);
            latest.current = next;
            return next;
          });
        }}
        onDragEnd={(event) => {
          if (event.canceled) {
            latest.current = snapshot.current;
            setItems(snapshot.current);
            return;
          }
          const id = event.operation.source?.id;
          if (id === undefined) return;
          // onDragOver already produced the final arrangement; persist it once
          if (JSON.stringify(latest.current) !== JSON.stringify(snapshot.current)) void persist(String(id), latest.current);
        }}
      >
        <div className="flex gap-4 overflow-x-auto pb-4">
          {board.columns.map((col) => {
            const ids = items[col.id] ?? [];
            return (
              <ColumnView
                key={col.id}
                id={col.id}
                title={col.title}
                count={ids.length}
                wipLimit={col.wipLimit}
                kind={col.kind}
                footer={
                  canEdit ? (
                    <div className="flex items-center border-t border-separator">
                      <AddCard
                        onAdd={async (input) => {
                          try {
                            apply(await api.post<Board>(`${base}/cards`, { columnId: col.id, ...input }));
                          } catch (err) {
                            toast.danger(errorMessage(err));
                            throw err;
                          }
                        }}
                      />
                      <Confirm
                        trigger={
                          <Button isIconOnly size="sm" variant="ghost" className="ml-auto mr-2" aria-label={t('deleteColumn')}>
                            <TrashBin className="size-4 text-muted" />
                          </Button>
                        }
                        title={`${t('deleteColumn')}: ${col.title}?`}
                        confirmLabel={tc('delete')}
                        onConfirm={async () => {
                          try {
                            apply(await api.del<Board>(`${base}/columns/${col.id}`).then(() => api.get<Board>(base)));
                          } catch (err) {
                            toast.danger(errorMessage(err));
                          }
                        }}
                      />
                    </div>
                  ) : null
                }
              >
                {ids.map((cardId, index) => {
                  const card = cards.get(cardId);
                  if (!card) return null;
                  return (
                    <CardView
                      key={cardId}
                      owner={owner}
                      repo={repo}
                      card={card}
                      index={index}
                      column={col.id}
                      canEdit={canEdit}
                      onRemove={async () => {
                        try {
                          await api.del(`${base}/cards/${cardId}`);
                          apply(await api.get<Board>(base));
                        } catch (err) {
                          toast.danger(errorMessage(err));
                        }
                      }}
                    />
                  );
                })}
              </ColumnView>
            );
          })}
          {canEdit ? (
            <form onSubmit={addColumn} className="flex w-72 shrink-0 flex-col gap-2 self-start rounded-2xl border border-dashed border-separator p-3">
              <input name="title" required placeholder={t('columnTitle')} aria-label={t('columnTitle')} className="h-9 rounded-lg border border-separator bg-surface px-2.5 text-sm outline-none focus:border-accent" />
              <input name="wip" type="number" min={0} placeholder={t('wipLimit')} aria-label={t('wipLimit')} className="h-9 rounded-lg border border-separator bg-surface px-2.5 text-sm outline-none focus:border-accent" />
              <Button type="submit" size="sm" variant="secondary">
                <Plus className="size-4" />
                {t('addColumn')}
              </Button>
            </form>
          ) : null}
        </div>
      </DragDropProvider>
    </div>
  );
}
