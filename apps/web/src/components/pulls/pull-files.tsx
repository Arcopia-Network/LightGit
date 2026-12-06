'use client';

import { Button, Chip, Popover, Radio, RadioGroup, toast } from '@heroui/react';
import { ChevronDown, CircleCheck } from '@gravity-ui/icons';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import useSWR from 'swr';
import { useCallback, useMemo, useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import type { Diff, PullRequest, ReviewThread } from '@/lib/types';
import { DiffView, type LineAnchor } from '@/components/code/diff-view';
import { MarkdownEditor } from '@/components/markdown/editor';
import { Markdown } from '@/components/markdown/markdown';
import { UserAvatar } from '@/components/ui/user-avatar';
import { RelativeTime } from '@/components/ui/time';
import { encodePath } from '@/lib/api';

interface PendingComment {
  path: string;
  side: 'LEFT' | 'RIGHT';
  line: number;
  body: string;
}

const key = (a: { path: string; side: string | null; line: number | null }) => `${a.path}\u0000${a.side ?? 'RIGHT'}\u0000${a.line ?? 0}`;

function Composer({ onCancel, onSingle, onReview, pendingMode }: { onCancel: () => void; onSingle: (body: string) => Promise<void>; onReview: (body: string) => void; pendingMode: boolean }) {
  const t = useTranslations('pulls');
  const tc = useTranslations('common');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <div className="m-3 rounded-xl border border-separator bg-surface p-3 font-sans" data-testid="line-composer">
      <MarkdownEditor value={body} onChange={setBody} autoFocus rows={4} ariaLabel={t('reply')} />
      <div className="mt-2 flex justify-end gap-2">
        <Button size="sm" variant="tertiary" onPress={onCancel}>
          {tc('cancel')}
        </Button>
        {!pendingMode ? (
          <Button
            size="sm"
            variant="secondary"
            isPending={busy}
            isDisabled={!body.trim()}
            data-testid="add-single-comment"
            onPress={async () => {
              setBusy(true);
              try {
                await onSingle(body);
              } finally {
                setBusy(false);
              }
            }}
          >
            {t('addSingleComment')}
          </Button>
        ) : null}
        <Button size="sm" isDisabled={!body.trim()} onPress={() => onReview(body)} data-testid="start-review">
          {pendingMode ? t('addReviewComment') : t('startReview')}
        </Button>
      </div>
    </div>
  );
}

function Thread({ owner, repo, pull, thread, canResolve, onChanged }: { owner: string; repo: string; pull: PullRequest; thread: ReviewThread; canResolve: boolean; onChanged: () => void }) {
  const t = useTranslations('pulls');
  const [reply, setReply] = useState('');
  const [replying, setReplying] = useState(false);
  const [busy, setBusy] = useState(false);
  const [collapsed, setCollapsed] = useState(thread.isResolved);
  const base = `/repos/${owner}/${repo}/pulls/${pull.number}`;
  const all = [thread, ...thread.replies];

  const toggleResolved = async () => {
    try {
      await api.post(`${base}/comments/${thread.id}/${thread.isResolved ? 'unresolve' : 'resolve'}`);
      onChanged();
    } catch (err) {
      toast.danger(errorMessage(err));
    }
  };

  return (
    <div className="m-3 overflow-hidden rounded-xl border border-separator bg-surface font-sans" data-testid="review-thread" data-resolved={thread.isResolved} data-outdated={thread.isOutdated}>
      {thread.isResolved || thread.isOutdated ? (
        <button type="button" className="flex w-full items-center gap-2 border-b border-separator bg-default/40 px-3 py-1.5 text-left text-xs text-muted" onClick={() => setCollapsed((c) => !c)}>
          {thread.isResolved ? (
            <Chip size="sm" variant="soft" color="success">
              <CircleCheck className="size-3" />
              {t('resolved')}
            </Chip>
          ) : null}
          {thread.isOutdated ? (
            <Chip size="sm" variant="soft" color="warning">
              {t('outdated')}
            </Chip>
          ) : null}
          <span className="truncate">{thread.body.split('\n')[0]}</span>
          <ChevronDown className={`ml-auto size-3.5 transition-transform ${collapsed ? '' : 'rotate-180'}`} />
        </button>
      ) : null}
      {!collapsed ? (
        <>
          <ul className="divide-y divide-separator">
            {all.map((c) => (
              <li key={c.id} className="flex gap-2.5 px-3 py-2.5" data-testid="thread-comment">
                <UserAvatar user={c.author} px={22} />
                <div className="min-w-0 flex-1">
                  <div className="text-xs">
                    <span className="font-semibold">{c.author?.username}</span> <RelativeTime date={c.createdAt} className="text-muted" />
                  </div>
                  <Markdown text={c.body} context={`${owner}/${repo}`} className="mt-1 text-sm" />
                </div>
              </li>
            ))}
          </ul>
          <div className="flex items-center gap-2 border-t border-separator bg-default/30 px-3 py-2">
            {replying ? (
              <div className="w-full">
                <MarkdownEditor value={reply} onChange={setReply} autoFocus rows={3} ariaLabel={t('reply')} />
                <div className="mt-2 flex justify-end gap-2">
                  <Button size="sm" variant="tertiary" onPress={() => setReplying(false)}>
                    ×
                  </Button>
                  <Button
                    size="sm"
                    isPending={busy}
                    isDisabled={!reply.trim()}
                    data-testid="send-reply"
                    onPress={async () => {
                      setBusy(true);
                      try {
                        await api.post(`${base}/comments`, { replyTo: thread.id, body: reply });
                        setReply('');
                        setReplying(false);
                        onChanged();
                      } catch (err) {
                        toast.danger(errorMessage(err));
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    {t('reviewComment')}
                  </Button>
                </div>
              </div>
            ) : (
              <>
                <input readOnly onFocus={() => setReplying(true)} placeholder={t('reply')} className="h-8 flex-1 rounded-lg border border-separator bg-surface px-2.5 text-sm" data-testid="reply-input" />
                {canResolve ? (
                  <Button size="sm" variant="secondary" onPress={() => void toggleResolved()} data-testid="toggle-resolve">
                    {thread.isResolved ? t('unresolve') : t('resolve')}
                  </Button>
                ) : null}
              </>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}

function ReviewPanel({ pendingCount, isAuthor, onSubmit }: { pendingCount: number; isAuthor: boolean; onSubmit: (event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES', body: string) => Promise<void> }) {
  const t = useTranslations('pulls');
  const [open, setOpen] = useState(false);
  const [body, setBody] = useState('');
  const [event, setEvent] = useState<'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'>('COMMENT');
  const [busy, setBusy] = useState(false);
  return (
    <Popover isOpen={open} onOpenChange={setOpen}>
      <Button size="sm" data-testid="review-changes">
        {t('reviewChanges')}
        {pendingCount ? <span className="rounded-full bg-accent-foreground/20 px-1.5 text-xs">{pendingCount}</span> : null}
        <ChevronDown className="size-3.5" />
      </Button>
      <Popover.Content placement="bottom end" className="w-[30rem] max-w-[95vw]">
        <Popover.Dialog aria-label={t('reviewChanges')} className="flex flex-col gap-3">
          <div className="font-semibold">{t('submitReview')}</div>
          <MarkdownEditor value={body} onChange={setBody} rows={4} ariaLabel={t('submitReview')} />
          <RadioGroup value={event} onChange={(v) => setEvent(v as typeof event)} name="event">
            {(
              [
                ['COMMENT', t('reviewComment'), t('reviewCommentHelp')],
                ['APPROVE', t('reviewApprove'), t('reviewApproveHelp')],
                ['REQUEST_CHANGES', t('reviewRequestChanges'), t('reviewRequestChangesHelp')],
              ] as const
            ).map(([value, label, help]) => (
              <Radio key={value} value={value} isDisabled={isAuthor && value !== 'COMMENT'} data-testid={`review-${value}`}>
                <Radio.Content>
                  <Radio.Control>
                    <Radio.Indicator />
                  </Radio.Control>
                  <div>
                    <div className="text-sm font-medium">{label}</div>
                    <div className="text-xs text-muted">{help}</div>
                  </div>
                </Radio.Content>
              </Radio>
            ))}
          </RadioGroup>
          <Button
            className="self-end"
            isPending={busy}
            data-testid="submit-review"
            onPress={async () => {
              setBusy(true);
              try {
                await onSubmit(event, body);
                setOpen(false);
                setBody('');
              } finally {
                setBusy(false);
              }
            }}
          >
            {t('submitReview')}
          </Button>
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}

export function PullFiles({ owner, repo, pull, diff, initialThreads, canReview, isAuthor, canResolve }: { owner: string; repo: string; pull: PullRequest; diff: Diff; initialThreads: ReviewThread[]; canReview: boolean; isAuthor: boolean; canResolve: boolean }) {
  const t = useTranslations('pulls');
  const router = useRouter();
  const base = `/repos/${owner}/${repo}/pulls/${pull.number}`;
  const { data: threads, mutate } = useSWR<ReviewThread[]>(`${base}/comments`, { fallbackData: initialThreads });
  const [composer, setComposer] = useState<LineAnchor | null>(null);
  const [pending, setPending] = useState<PendingComment[]>([]);

  const byLine = useMemo(() => {
    const m = new Map<string, ReviewThread[]>();
    for (const th of threads ?? []) {
      if (!th.path || th.line === null) continue;
      const k = key({ path: th.path, side: th.side, line: th.line });
      m.set(k, [...(m.get(k) ?? []), th]);
    }
    return m;
  }, [threads]);

  const submitSingle = async (a: LineAnchor, body: string) => {
    try {
      await api.post(`${base}/comments`, { path: a.path, side: a.side, line: a.line, body, commitSha: pull.head.sha });
      setComposer(null);
      await mutate();
    } catch (err) {
      toast.danger(errorMessage(err));
    }
  };

  const submitReview = async (event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES', body: string) => {
    try {
      await api.post(`${base}/reviews`, { event, body, commitSha: pull.head.sha, comments: pending });
      setPending([]);
      await mutate();
      toast.success(t('submitReview'));
      router.refresh();
    } catch (err) {
      toast.danger(errorMessage(err));
      throw err;
    }
  };

  const renderAfterLine = useCallback(
    (a: LineAnchor) => {
      const k = key(a);
      const existing = byLine.get(k) ?? [];
      const drafts = pending.filter((p) => key(p) === k);
      const open = composer && key(composer) === k;
      if (!existing.length && !drafts.length && !open) return null;
      return (
        <div>
          {existing.map((th) => (
            <Thread key={th.id} owner={owner} repo={repo} pull={pull} thread={th} canResolve={canResolve} onChanged={() => void mutate()} />
          ))}
          {drafts.map((d, i) => (
            <div key={i} className="m-3 rounded-xl border border-dashed border-accent/50 bg-accent/5 px-3 py-2 font-sans text-sm" data-testid="pending-comment">
              <Chip size="sm" variant="soft" color="accent">
                {t('pendingComments', { count: 1 })}
              </Chip>
              <Markdown text={d.body} className="mt-1" />
            </div>
          ))}
          {open ? (
            <Composer
              pendingMode={pending.length > 0}
              onCancel={() => setComposer(null)}
              onSingle={(body) => submitSingle(a, body)}
              onReview={(body) => {
                setPending((p) => [...p, { ...a, body }]);
                setComposer(null);
              }}
            />
          ) : null}
        </div>
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [byLine, pending, composer, canResolve],
  );

  return (
    <div className="flex flex-col gap-4" data-testid="pull-files">
      {canReview && pull.state === 'open' ? (
        <div className="sticky top-14 z-20 flex items-center justify-end gap-3 rounded-xl bg-background/90 py-2 backdrop-blur">
          {pending.length ? <span className="text-sm text-muted">{t('pendingComments', { count: pending.length })}</span> : null}
          <ReviewPanel pendingCount={pending.length} isAuthor={isAuthor} onSubmit={submitReview} />
        </div>
      ) : null}
      <DiffView
        diff={diff}
        fileHref={(f) => (f.status === 'deleted' ? null : `/${owner}/${repo}/src/${pull.head.sha}/${encodePath(f.newPath)}`)}
        onLineComment={canReview && pull.state === 'open' ? setComposer : undefined}
        renderAfterLine={renderAfterLine}
        threadCount={(path) => (threads ?? []).filter((th) => th.path === path).length}
      />
    </div>
  );
}
