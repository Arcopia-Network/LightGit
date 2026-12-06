'use client';

import { Button, Popover, toast } from '@heroui/react';
import { Gear, Check, CircleCheckFill, CircleXmarkFill, Comment as CommentIcon, Clock } from '@gravity-ui/icons';
import { useTranslations } from 'next-intl';
import useSWR from 'swr';
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import type { PullRequest, Review, UserBrief } from '@/lib/types';
import { UserAvatar } from '@/components/ui/user-avatar';

/** Sidebar block: latest review per reviewer + pending review requests */
export function Reviewers({ owner, repo, pull, canTriage, onChange }: { owner: string; repo: string; pull: PullRequest; canTriage: boolean; onChange: () => void }) {
  const t = useTranslations('pulls');
  const base = `/repos/${owner}/${repo}`;
  const { data: reviews } = useSWR<Review[]>(`${base}/pulls/${pull.number}/reviews`);
  const { data: users } = useSWR<UserBrief[]>(canTriage ? `${base}/assignees` : null);
  const [open, setOpen] = useState(false);
  const [requested, setRequested] = useState(pull.requestedReviewers);

  const latest = new Map<string, Review>();
  for (const r of reviews ?? []) {
    if (!r.reviewer || r.state === 'pending' || r.state === 'commented') continue;
    latest.set(r.reviewer.id, r);
  }
  const commented = new Map<string, Review>();
  for (const r of reviews ?? []) if (r.reviewer && r.state === 'commented' && !latest.has(r.reviewer.id)) commented.set(r.reviewer.id, r);

  const toggle = async (u: UserBrief) => {
    const has = requested.some((x) => x.id === u.id);
    try {
      const next = await api.request<PullRequest>(`${base}/pulls/${pull.number}/requested_reviewers`, { method: has ? 'DELETE' : 'POST', body: { reviewers: [u.username] } });
      setRequested(next.requestedReviewers);
      onChange();
    } catch (err) {
      toast.danger(errorMessage(err));
    }
  };

  const icon = (state: string) =>
    state === 'approved' ? <CircleCheckFill className="size-4 text-success" /> : state === 'changes_requested' ? <CircleXmarkFill className="size-4 text-danger" /> : state === 'dismissed' ? <CircleXmarkFill className="size-4 text-muted" /> : <CommentIcon className="size-4 text-muted" />;

  return (
    <section className="border-b border-separator pb-4 text-sm" data-testid="reviewers">
      <div className="mb-2 flex items-center justify-between text-xs font-semibold text-muted">
        {t('reviewers')}
        {canTriage ? (
          <Popover isOpen={open} onOpenChange={setOpen}>
            <Button isIconOnly size="sm" variant="ghost" aria-label={t('requestReview')} className="size-6 min-w-6" data-testid="request-review">
              <Gear className="size-3.5" />
            </Button>
            <Popover.Content placement="bottom end" className="w-72 p-0">
              <Popover.Dialog aria-label={t('requestReview')} className="max-h-80 overflow-y-auto p-1">
                {(users ?? [])
                  .filter((u) => u.id !== pull.author?.id)
                  .map((u) => (
                    <button key={u.id} type="button" className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-default" onClick={() => void toggle(u)} data-testid="reviewer-option">
                      <Check className={`size-4 ${requested.some((x) => x.id === u.id) ? 'opacity-100' : 'opacity-0'}`} />
                      <UserAvatar user={u} px={20} link={false} />
                      {u.username}
                    </button>
                  ))}
              </Popover.Dialog>
            </Popover.Content>
          </Popover>
        ) : null}
      </div>
      <ul className="flex flex-col gap-1.5">
        {[...latest.values(), ...commented.values()].map((r) => (
          <li key={r.id} className="flex items-center gap-2" data-testid={`review-state-${r.state}`}>
            <UserAvatar user={r.reviewer} px={20} />
            <span className={`font-semibold ${r.isStale ? 'text-muted line-through' : ''}`}>{r.reviewer?.username}</span>
            <span className="ml-auto">{icon(r.state)}</span>
          </li>
        ))}
        {requested
          .filter((u) => !latest.has(u.id))
          .map((u) => (
            <li key={u.id} className="flex items-center gap-2">
              <UserAvatar user={u} px={20} />
              <span className="font-semibold">{u.username}</span>
              <Clock className="ml-auto size-4 text-warning" />
            </li>
          ))}
        {pull.requestedTeams.map((team) => (
          <li key={team.id} className="flex items-center gap-2 text-muted">
            @{team.name}
            <Clock className="ml-auto size-4 text-warning" />
          </li>
        ))}
        {latest.size === 0 && commented.size === 0 && requested.length === 0 && pull.requestedTeams.length === 0 ? <li className="text-muted">{t('noReviewers')}</li> : null}
      </ul>
    </section>
  );
}
