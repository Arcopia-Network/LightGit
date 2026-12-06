'use client';

import { Button, Form, Input, Label as FieldLabel, Modal, ProgressBar, TextArea, TextField, toast } from '@heroui/react';
import { Flag, Plus, Pencil, TrashBin, Calendar } from '@gravity-ui/icons';
import NextLink from 'next/link';
import { useRouter } from 'next/navigation';
import { useFormatter, useTranslations } from 'next-intl';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '@/lib/api';
import type { Milestone } from '@/lib/types';
import { Confirm } from '@/components/ui/confirm';
import { Empty } from '@/components/ui/empty';

export function MilestoneManager({ owner, repo, initial, state, canEdit }: { owner: string; repo: string; initial: Milestone[]; state: 'open' | 'closed'; canEdit: boolean }) {
  const t = useTranslations('issues');
  const tc = useTranslations('common');
  const format = useFormatter();
  const router = useRouter();
  const [list, setList] = useState(initial);
  const [editing, setEditing] = useState<Milestone | null>(null);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const base = `/repos/${owner}/${repo}`;

  const save = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    const due = String(d.get('dueDate') ?? '');
    const body = { title: String(d.get('title')), description: String(d.get('description') ?? ''), dueDate: due ? new Date(`${due}T00:00:00Z`).toISOString() : null };
    setPending(true);
    try {
      if (editing) await api.patch(`${base}/milestones/${editing.id}`, body);
      else await api.post(`${base}/milestones`, body);
      setOpen(false);
      router.refresh();
      setList(await api.get<Milestone[]>(`${base}/milestones`, { state }));
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  const setState = async (m: Milestone, next: 'open' | 'closed') => {
    try {
      await api.patch(`${base}/milestones/${m.id}`, { state: next });
      setList((l) => l.filter((x) => x.id !== m.id));
    } catch (err) {
      toast.danger(errorMessage(err));
    }
  };

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-4">
        <h1 className="text-lg font-semibold">{t('milestones')}</h1>
        <div className="flex gap-3 text-sm">
          <NextLink href="?state=open" className={state === 'open' ? 'font-semibold' : 'text-muted'}>
            {t('showOpen')}
          </NextLink>
          <NextLink href="?state=closed" className={state === 'closed' ? 'font-semibold' : 'text-muted'}>
            {t('showClosed')}
          </NextLink>
        </div>
        {canEdit ? (
          <Button size="sm" className="ml-auto" onPress={() => { setEditing(null); setOpen(true); }} data-testid="new-milestone">
            <Plus className="size-4" />
            {t('newMilestone')}
          </Button>
        ) : null}
      </div>
      <Modal isOpen={open} onOpenChange={setOpen}>
        <Modal.Backdrop>
          <Modal.Container>
            <Modal.Dialog className="sm:max-w-md">
              <Modal.CloseTrigger />
              <Modal.Header>
                <Modal.Heading>{editing ? tc('edit') : t('newMilestone')}</Modal.Heading>
              </Modal.Header>
              <Form onSubmit={save}>
                <Modal.Body className="flex flex-col gap-4">
                  <TextField name="title" isRequired defaultValue={editing?.title} autoFocus>
                    <FieldLabel>{t('titlePlaceholder')}</FieldLabel>
                    <Input />
                  </TextField>
                  <TextField name="dueDate" defaultValue={editing?.dueDate?.slice(0, 10)}>
                    <FieldLabel>{t('dueDate')}</FieldLabel>
                    <Input type="date" />
                  </TextField>
                  <TextField name="description" defaultValue={editing?.description}>
                    <FieldLabel>{tc('description')}</FieldLabel>
                    <TextArea rows={4} />
                  </TextField>
                </Modal.Body>
                <Modal.Footer>
                  <Button slot="close" variant="tertiary">
                    {tc('cancel')}
                  </Button>
                  <Button type="submit" isPending={pending}>
                    {tc('save')}
                  </Button>
                </Modal.Footer>
              </Form>
            </Modal.Dialog>
          </Modal.Container>
        </Modal.Backdrop>
      </Modal>
      {list.length === 0 ? (
        <Empty icon={<Flag />} title={tc('emptyTitle')} />
      ) : (
        <ul className="divide-y divide-separator overflow-hidden rounded-2xl border border-separator bg-surface">
          {list.map((m) => (
            <li key={m.id} className="grid grid-cols-1 gap-3 px-4 py-4 md:grid-cols-[minmax(0,1fr)_18rem]" data-testid="milestone-row">
              <div className="min-w-0">
                <NextLink href={`/${owner}/${repo}/issues?q=${encodeURIComponent(`milestone:"${m.title}" is:all`)}`} className="text-lg font-semibold hover:text-accent">
                  {m.title}
                </NextLink>
                <div className="mt-1 flex items-center gap-2 text-xs text-muted">
                  <Calendar className="size-3.5" />
                  {m.dueDate ? t('dueOn', { date: format.dateTime(new Date(m.dueDate), { dateStyle: 'medium', timeZone: 'UTC' }) }) : t('noDueDate')}
                </div>
                {m.description ? <p className="mt-2 text-sm text-muted">{m.description}</p> : null}
              </div>
              <div className="flex flex-col gap-2">
                <ProgressBar value={m.progress ?? 0} aria-label={t('progress', { percent: m.progress ?? 0 })}>
                  <ProgressBar.Track>
                    <ProgressBar.Fill />
                  </ProgressBar.Track>
                </ProgressBar>
                <div className="flex items-center justify-between text-xs text-muted">
                  <span>{t('progress', { percent: m.progress ?? 0 })}</span>
                  <span>{t('openClosed', { open: m.openIssues ?? 0, closed: m.closedIssues ?? 0 })}</span>
                </div>
                {canEdit ? (
                  <div className="flex justify-end gap-1">
                    <Button size="sm" variant="ghost" onPress={() => { setEditing(m); setOpen(true); }}>
                      <Pencil className="size-3.5" />
                      {tc('edit')}
                    </Button>
                    <Button size="sm" variant="ghost" onPress={() => void setState(m, m.state === 'open' ? 'closed' : 'open')}>
                      {m.state === 'open' ? t('closeMilestone') : t('reopenMilestone')}
                    </Button>
                    <Confirm
                      trigger={
                        <Button isIconOnly size="sm" variant="ghost" aria-label={tc('delete')}>
                          <TrashBin className="size-4 text-danger" />
                        </Button>
                      }
                      title={`${tc('delete')} ${m.title}?`}
                      confirmLabel={tc('delete')}
                      onConfirm={async () => {
                        await api.del(`${base}/milestones/${m.id}`);
                        setList((l) => l.filter((x) => x.id !== m.id));
                      }}
                    />
                  </div>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
