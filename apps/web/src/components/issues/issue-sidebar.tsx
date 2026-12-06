'use client';

import { Button, Popover, toast } from '@heroui/react';
import { Gear, Check } from '@gravity-ui/icons';
import { useTranslations } from 'next-intl';
import useSWR from 'swr';
import { useState, type ReactNode } from 'react';
import { api, errorMessage } from '@/lib/api';
import type { Issue, Label as LabelT, Milestone, UserBrief } from '@/lib/types';
import { LabelChip } from './label-chip';
import { UserAvatar } from '@/components/ui/user-avatar';

function Section({ title, editor, children, testId }: { title: string; editor?: ReactNode; children: ReactNode; testId?: string }) {
  return (
    <section className="border-b border-separator pb-4" data-testid={testId}>
      <div className="mb-2 flex items-center justify-between text-xs font-semibold text-muted">
        {title}
        {editor}
      </div>
      {children}
    </section>
  );
}

interface Props {
  owner: string;
  repo: string;
  issue: Issue;
  canTriage: boolean;
  onChange: (i: Issue) => void;
  extraTop?: ReactNode;
}

/** Labels / assignees / milestone pickers (triage permission required to edit) */
export function IssueSidebar({ owner, repo, issue, canTriage, onChange, extraTop }: Props) {
  const t = useTranslations('issues');
  const base = `/repos/${owner}/${repo}`;
  const { data: labels } = useSWR<LabelT[]>(canTriage ? `${base}/labels` : null);
  const { data: milestones } = useSWR<Milestone[]>(canTriage ? `${base}/milestones?state=open` : null);
  const { data: assignable } = useSWR<UserBrief[]>(canTriage ? `${base}/assignees` : null);
  const [labelsOpen, setLabelsOpen] = useState(false);
  const [assignOpen, setAssignOpen] = useState(false);
  const [msOpen, setMsOpen] = useState(false);

  const call = async (fn: () => Promise<Issue>) => {
    try {
      onChange(await fn());
    } catch (err) {
      toast.danger(errorMessage(err));
    }
  };

  const toggleLabel = (id: string) => {
    const has = issue.labels.some((l) => l.id === id);
    void call(() => api.request<Issue>(`${base}/issues/${issue.number}/labels`, { method: has ? 'DELETE' : 'POST', body: { labelIds: [id] } }));
  };
  const toggleAssignee = (username: string) => {
    const has = issue.assignees.some((a) => a.username === username);
    void call(() => api.request<Issue>(`${base}/issues/${issue.number}/assignees`, { method: has ? 'DELETE' : 'POST', body: { assignees: [username] } }));
  };
  const setMilestone = (id: string | null) => {
    setMsOpen(false);
    void call(() => api.patch<Issue>(`${base}/issues/${issue.number}`, { milestoneId: id }));
  };

  const gear = (open: boolean, setOpen: (b: boolean) => void, label: string, content: ReactNode) =>
    canTriage ? (
      <Popover isOpen={open} onOpenChange={setOpen}>
        <Button isIconOnly size="sm" variant="ghost" aria-label={label} className="size-6 min-w-6" data-testid={`edit-${label.toLowerCase()}`}>
          <Gear className="size-3.5" />
        </Button>
        <Popover.Content placement="bottom end" className="w-72 p-0">
          <Popover.Dialog aria-label={label} className="max-h-80 overflow-y-auto p-1">
            {content}
          </Popover.Dialog>
        </Popover.Content>
      </Popover>
    ) : null;

  const users = assignable ?? [];

  return (
    <aside className="flex flex-col gap-4 text-sm" data-testid="issue-sidebar">
      {extraTop}
      <Section
        title={t('assignees')}
        testId="assignees"
        editor={gear(
          assignOpen,
          setAssignOpen,
          t('assignees'),
          users.map((u) => (
            <button key={u.id} type="button" className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-default" onClick={() => toggleAssignee(u.username)}>
              <Check className={`size-4 ${issue.assignees.some((a) => a.id === u.id) ? 'opacity-100' : 'opacity-0'}`} />
              <UserAvatar user={u} px={20} link={false} />
              {u.username}
            </button>
          )),
        )}
      >
        {issue.assignees.length ? (
          <ul className="flex flex-col gap-1.5">
            {issue.assignees.map((a) => (
              <li key={a.id} className="flex items-center gap-2">
                <UserAvatar user={a} px={20} />
                <span className="font-semibold">{a.username}</span>
              </li>
            ))}
          </ul>
        ) : (
          <span className="text-muted">{t('noAssignees')}</span>
        )}
      </Section>
      <Section
        title={t('labels')}
        testId="labels"
        editor={gear(
          labelsOpen,
          setLabelsOpen,
          t('labels'),
          (labels ?? []).map((l) => (
            <button key={l.id} type="button" className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-default" onClick={() => toggleLabel(l.id)} data-testid="label-option">
              <Check className={`size-4 shrink-0 ${issue.labels.some((x) => x.id === l.id) ? 'opacity-100' : 'opacity-0'}`} />
              <LabelChip label={l} />
              <span className="truncate text-xs text-muted">{l.description}</span>
            </button>
          )),
        )}
      >
        {issue.labels.length ? (
          <div className="flex flex-wrap gap-1.5">
            {issue.labels.map((l) => (
              <LabelChip key={l.id} label={l} />
            ))}
          </div>
        ) : (
          <span className="text-muted">{t('noLabels')}</span>
        )}
      </Section>
      <Section
        title={t('milestone')}
        testId="milestone"
        editor={gear(
          msOpen,
          setMsOpen,
          t('milestone'),
          <>
            <button type="button" className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-muted hover:bg-default" onClick={() => setMilestone(null)}>
              {t('noMilestone')}
            </button>
            {(milestones ?? []).map((m) => (
              <button key={m.id} type="button" className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-default" onClick={() => setMilestone(m.id)}>
                <Check className={`size-4 ${issue.milestone?.id === m.id ? 'opacity-100' : 'opacity-0'}`} />
                {m.title}
              </button>
            ))}
          </>,
        )}
      >
        {issue.milestone ? (
          <a href={`/${owner}/${repo}/milestones`} className="font-semibold hover:text-accent">
            {issue.milestone.title}
          </a>
        ) : (
          <span className="text-muted">{t('noMilestone')}</span>
        )}
      </Section>
    </aside>
  );
}
