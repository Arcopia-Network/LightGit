'use client';

import { Button, Card, Form, Input, Label as FieldLabel, TextField, toast } from '@heroui/react';
import { Check } from '@gravity-ui/icons';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import useSWR from 'swr';
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import type { Label, Milestone, UserBrief } from '@/lib/types';
import { MarkdownEditor } from '@/components/markdown/editor';
import { LabelChip } from './label-chip';
import { UserAvatar } from '@/components/ui/user-avatar';

export function NewIssueForm({ owner, repo, canTriage }: { owner: string; repo: string; canTriage: boolean }) {
  const t = useTranslations('issues');
  const router = useRouter();
  const base = `/repos/${owner}/${repo}`;
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [labelIds, setLabelIds] = useState<string[]>([]);
  const [assignees, setAssignees] = useState<string[]>([]);
  const [milestoneId, setMilestoneId] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const { data: labels } = useSWR<Label[]>(canTriage ? `${base}/labels` : null);
  const { data: milestones } = useSWR<Milestone[]>(canTriage ? `${base}/milestones?state=open` : null);
  const { data: users } = useSWR<UserBrief[]>(canTriage ? `${base}/assignees` : null);

  const submit = async () => {
    if (!title.trim()) return;
    setPending(true);
    try {
      const issue = await api.post<{ number: number }>(`${base}/issues`, { title, body, labelIds, assignees, milestoneId });
      router.push(`/${owner}/${repo}/issues/${issue.number}`);
    } catch (err) {
      toast.danger(errorMessage(err));
      setPending(false);
    }
  };

  const toggle = (list: string[], v: string) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

  return (
    <div className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_16rem]">
      <Card className="p-2">
        <Card.Content>
          <Form
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
            data-testid="new-issue-form"
          >
            <TextField value={title} onChange={setTitle} isRequired autoFocus name="title">
              <FieldLabel>{t('titlePlaceholder')}</FieldLabel>
              <Input />
            </TextField>
            <MarkdownEditor value={body} onChange={setBody} placeholder={t('bodyPlaceholder')} context={`${owner}/${repo}`} rows={10} onSubmit={() => void submit()} />
            <Button type="submit" isPending={pending} className="self-end" data-testid="submit-issue">
              {t('submitIssue')}
            </Button>
          </Form>
        </Card.Content>
      </Card>
      {canTriage ? (
        <aside className="flex flex-col gap-5 text-sm">
          <section>
            <h3 className="mb-2 text-xs font-semibold text-muted">{t('assignees')}</h3>
            <div className="flex flex-col gap-1">
              {(users ?? []).map((u) => (
                <button key={u.id} type="button" onClick={() => setAssignees(toggle(assignees, u.username))} className="flex items-center gap-2 rounded-lg px-2 py-1 text-left hover:bg-default">
                  <Check className={`size-4 ${assignees.includes(u.username) ? 'opacity-100' : 'opacity-0'}`} />
                  <UserAvatar user={u} px={18} link={false} />
                  {u.username}
                </button>
              ))}
            </div>
          </section>
          <section>
            <h3 className="mb-2 text-xs font-semibold text-muted">{t('labels')}</h3>
            <div className="flex flex-col gap-1">
              {(labels ?? []).map((l) => (
                <button key={l.id} type="button" onClick={() => setLabelIds(toggle(labelIds, l.id))} className="flex items-center gap-2 rounded-lg px-2 py-1 text-left hover:bg-default">
                  <Check className={`size-4 shrink-0 ${labelIds.includes(l.id) ? 'opacity-100' : 'opacity-0'}`} />
                  <LabelChip label={l} />
                </button>
              ))}
            </div>
          </section>
          <section>
            <h3 className="mb-2 text-xs font-semibold text-muted">{t('milestone')}</h3>
            <div className="flex flex-col gap-1">
              {(milestones ?? []).map((m) => (
                <button key={m.id} type="button" onClick={() => setMilestoneId(milestoneId === m.id ? null : m.id)} className="flex items-center gap-2 rounded-lg px-2 py-1 text-left hover:bg-default">
                  <Check className={`size-4 ${milestoneId === m.id ? 'opacity-100' : 'opacity-0'}`} />
                  {m.title}
                </button>
              ))}
            </div>
          </section>
        </aside>
      ) : null}
    </div>
  );
}
