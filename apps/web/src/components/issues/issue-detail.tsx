'use client';

import { Button, Chip, Input, TextField, toast } from '@heroui/react';
import { CircleCheck, CircleExclamation, Lock, LockOpen, Pencil } from '@gravity-ui/icons';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import useSWR from 'swr';
import { useState, type ReactNode } from 'react';
import { api, errorMessage } from '@/lib/api';
import type { Issue, TimelineItem } from '@/lib/types';
import { useSession } from '@/components/layout/session';
import { MarkdownEditor } from '@/components/markdown/editor';
import { RelativeTime } from '@/components/ui/time';
import { UserAvatar } from '@/components/ui/user-avatar';
import { FadeIn } from '@/components/ui/motion';
import { CommentCard } from './comment-card';
import { TimelineEvent } from './timeline-event';
import { IssueSidebar } from './issue-sidebar';
import { IssueStateIcon } from './issue-list';

interface Props {
  owner: string;
  repo: string;
  initial: Issue;
  initialTimeline: TimelineItem[];
  /** PR pages inject their header extras, tabs and merge box */
  headerExtra?: ReactNode;
  beforeComposer?: ReactNode;
  sidebarTop?: ReactNode;
  hideStateButton?: boolean;
}

export function IssueDetail({ owner, repo, initial, initialTimeline, headerExtra, beforeComposer, sidebarTop, hideStateButton }: Props) {
  const t = useTranslations('issues');
  const tc = useTranslations('common');
  const tp = useTranslations('pulls');
  const router = useRouter();
  const { user } = useSession();
  const [issue, setIssue] = useState<Issue>(initial);
  const [editingTitle, setEditingTitle] = useState(false);
  const [title, setTitle] = useState(initial.title);
  const [comment, setComment] = useState('');
  const [pending, setPending] = useState<false | 'comment' | 'state'>(false);
  const base = `/repos/${owner}/${repo}`;
  const { data: timeline, mutate } = useSWR<TimelineItem[]>(`${base}/issues/${issue.number}/timeline`, { fallbackData: initialTimeline });
  const canTriage = Boolean(issue.viewer?.canTriage);
  const canEdit = Boolean(issue.viewer?.canEdit);
  const canComment = Boolean(user) && (!issue.isLocked || canTriage);

  const merge = (next: Issue) => setIssue((prev) => ({ ...prev, ...next, viewer: prev.viewer, reactions: prev.reactions }));

  const saveTitle = async () => {
    try {
      merge(await api.patch<Issue>(`${base}/issues/${issue.number}`, { title }));
      setEditingTitle(false);
      void mutate();
    } catch (err) {
      toast.danger(errorMessage(err));
    }
  };

  const submitComment = async (closeAfter?: 'closed' | 'open') => {
    setPending(closeAfter ? 'state' : 'comment');
    try {
      if (comment.trim()) {
        await api.post(`${base}/issues/${issue.number}/comments`, { body: comment });
        setComment('');
      }
      if (closeAfter) merge(await api.patch<Issue>(`${base}/issues/${issue.number}`, { state: closeAfter }));
      await mutate();
      router.refresh();
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  const toggleLock = async () => {
    try {
      if (issue.isLocked) await api.del(`${base}/issues/${issue.number}/lock`);
      else await api.put(`${base}/issues/${issue.number}/lock`, { reason: 'resolved' });
      setIssue((i) => ({ ...i, isLocked: !i.isLocked }));
      await mutate();
    } catch (err) {
      toast.danger(errorMessage(err));
    }
  };

  const toggleTask = async (index: number, checked: boolean) => {
    const lines = issue.body;
    let i = -1;
    const next = lines.replace(/^(\s*[-*+] \[)( |x|X)(\] )/gm, (all, a: string, _b: string, c: string) => {
      i += 1;
      return i === index ? `${a}${checked ? 'x' : ' '}${c}` : all;
    });
    try {
      merge(await api.patch<Issue>(`${base}/issues/${issue.number}`, { body: next }));
    } catch (err) {
      toast.danger(errorMessage(err));
    }
  };

  const stateChip =
    issue.state === 'open' ? (
      <Chip color="success" variant="primary" className="gap-1 text-white" data-testid="issue-state">
        <IssueStateIcon issue={{ state: 'open', isPull: issue.isPull, pull: null }} className="size-3.5 !text-white" />
        {tc('open')}
      </Chip>
    ) : (
      <Chip variant="primary" className="gap-1 bg-[oklch(0.6_0.2_300)] text-white" data-testid="issue-state">
        <IssueStateIcon issue={{ state: issue.state, isPull: issue.isPull, pull: { state: issue.state, isDraft: false, reviewState: '', head: '', base: '' } }} className="size-3.5 !text-white" />
        {issue.state === 'merged' ? tc('merged') : tc('closed')}
      </Chip>
    );

  return (
    <FadeIn className="flex flex-col gap-6">
      <header className="border-b border-separator pb-4">
        {editingTitle ? (
          <div className="flex items-center gap-2">
            <TextField value={title} onChange={setTitle} className="flex-1" aria-label={t('titlePlaceholder')}>
              <Input className="text-lg" autoFocus />
            </TextField>
            <Button size="sm" onPress={() => void saveTitle()}>
              {tc('save')}
            </Button>
            <Button size="sm" variant="tertiary" onPress={() => setEditingTitle(false)}>
              {tc('cancel')}
            </Button>
          </div>
        ) : (
          <div className="flex items-start gap-3">
            <h1 className="flex-1 text-2xl font-semibold" data-testid="issue-title">
              {issue.title} <span className="font-normal text-muted">#{issue.number}</span>
            </h1>
            {canEdit ? (
              <Button size="sm" variant="secondary" onPress={() => setEditingTitle(true)}>
                <Pencil className="size-3.5" />
                {tc('edit')}
              </Button>
            ) : null}
          </div>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-2 text-sm text-muted">
          {stateChip}
          {headerExtra ?? (
            <span>
              <span className="font-semibold text-foreground">{issue.author?.username ?? 'ghost'}</span> · <RelativeTime date={issue.createdAt} /> · {t('commentsCount', { count: issue.numComments })}
            </span>
          )}
        </div>
      </header>

      <div className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_16rem]">
        <div className="flex min-w-0 flex-col gap-4">
          <CommentCard
            owner={owner}
            repo={repo}
            body={issue.body}
            author={issue.author}
            createdAt={issue.createdAt}
            reactions={issue.reactions ?? []}
            reactionEndpoint={`${base}/issues/${issue.number}/reactions`}
            editEndpoint={`${base}/issues/${issue.number}`}
            canModerate={canEdit}
            anchorId="issue-body"
            isIssueBody
            onEdited={(body) => setIssue((i) => ({ ...i, body }))}
            onToggleTask={(idx, checked) => void toggleTask(idx, checked)}
          />
          <div className="relative flex flex-col">
            <div aria-hidden className="absolute bottom-0 left-[1.9rem] top-0 hidden w-px bg-separator sm:block" />
            {(timeline ?? []).map((item, idx) =>
              item.type === 'comment' && item.comment ? (
                <div key={item.comment.id} className="relative py-2">
                  <CommentCard
                    owner={owner}
                    repo={repo}
                    body={item.comment.body}
                    author={item.comment.author}
                    createdAt={item.comment.createdAt}
                    editedAt={item.comment.editedAt}
                    reactions={item.comment.reactions}
                    reactionEndpoint={`${base}/issues/comments/${item.comment.id}/reactions`}
                    editEndpoint={item.comment.kind === 'comment' ? `${base}/issues/comments/${item.comment.id}` : undefined}
                    deleteEndpoint={item.comment.kind === 'comment' ? `${base}/issues/comments/${item.comment.id}` : undefined}
                    canModerate={canTriage}
                    anchorId={`comment-${item.comment.id}`}
                    onDeleted={() => void mutate()}
                  />
                </div>
              ) : item.event ? (
                <TimelineEvent key={item.event.id ?? idx} item={item} owner={owner} repo={repo} />
              ) : null,
            )}
          </div>
          {beforeComposer}
          {issue.isLocked ? (
            <p className="flex items-center gap-2 rounded-xl bg-default/60 px-4 py-3 text-sm text-muted" data-testid="locked-notice">
              <Lock className="size-4" />
              {t('locked')}
            </p>
          ) : null}
          {canComment ? (
            <div className="flex gap-3" data-testid="comment-composer">
              <div className="hidden sm:block">
                <UserAvatar user={user!} px={36} />
              </div>
              <div className="flex-1 rounded-2xl border border-separator bg-surface p-3">
                <MarkdownEditor value={comment} onChange={setComment} placeholder={t('bodyPlaceholder')} context={`${owner}/${repo}`} ariaLabel={t('bodyPlaceholder')} onSubmit={() => void submitComment()} />
                <div className="mt-3 flex flex-wrap justify-end gap-2">
                  {canEdit && !hideStateButton && issue.state !== 'merged' ? (
                    <Button variant="secondary" isPending={pending === 'state'} isDisabled={Boolean(pending)} onPress={() => void submitComment(issue.state === 'open' ? 'closed' : 'open')} data-testid="toggle-state">
                      {issue.state === 'open' ? <CircleCheck className="size-4 text-[oklch(0.6_0.2_300)]" /> : <CircleExclamation className="size-4 text-success" />}
                      {issue.state === 'open' ? (comment.trim() ? t('closeWithComment') : issue.isPull ? tp('close') : t('closeIssue')) : issue.isPull ? tp('reopen') : t('reopenIssue')}
                    </Button>
                  ) : null}
                  <Button isPending={pending === 'comment'} isDisabled={!comment.trim() || Boolean(pending)} onPress={() => void submitComment()} data-testid="comment-submit">
                    {t('comment')}
                  </Button>
                </div>
              </div>
            </div>
          ) : !user ? (
            <p className="rounded-xl border border-separator px-4 py-3 text-center text-sm text-muted">{t('signInToComment')}</p>
          ) : null}
        </div>
        <IssueSidebar
          owner={owner}
          repo={repo}
          issue={issue}
          canTriage={canTriage}
          onChange={(next) => {
            merge(next);
            void mutate();
          }}
          extraTop={
            <>
              {sidebarTop}
              {canTriage ? (
                <Button size="sm" variant="ghost" className="justify-start" onPress={() => void toggleLock()} data-testid="toggle-lock">
                  {issue.isLocked ? <LockOpen className="size-4" /> : <Lock className="size-4" />}
                  {issue.isLocked ? t('unlock') : t('lock')}
                </Button>
              ) : null}
            </>
          }
        />
      </div>
    </FadeIn>
  );
}
