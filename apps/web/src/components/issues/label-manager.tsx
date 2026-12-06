'use client';

import { Button, Checkbox, Form, Input, Label as FieldLabel, Modal, TextField, toast } from '@heroui/react';
import { Plus, Pencil, TrashBin, Tag } from '@gravity-ui/icons';
import NextLink from 'next/link';
import { useTranslations } from 'next-intl';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '@/lib/api';
import type { Label } from '@/lib/types';
import { LabelChip } from './label-chip';
import { Confirm } from '@/components/ui/confirm';
import { Empty } from '@/components/ui/empty';

const PALETTE = ['#d73a4a', '#e99695', '#f9d0c4', '#fbca04', '#fef2c0', '#0e8a16', '#c2e0c6', '#006b75', '#1d76db', '#0052cc', '#5319e7', '#d4c5f9', '#6366f1', '#ededed', '#000000'];

export function LabelManager({ owner, repo, initial, canEdit }: { owner: string; repo: string; initial: Array<Label & { scope: string }>; canEdit: boolean }) {
  const t = useTranslations('issues');
  const tc = useTranslations('common');
  const [labels, setLabels] = useState(initial);
  const [editing, setEditing] = useState<(Label & { scope?: string }) | null>(null);
  const [open, setOpen] = useState(false);
  const [color, setColor] = useState('#6366f1');
  const [pending, setPending] = useState(false);
  const base = `/repos/${owner}/${repo}`;

  const openEditor = (l: (Label & { scope?: string }) | null) => {
    setEditing(l);
    setColor(l?.color ?? PALETTE[Math.floor(Math.random() * PALETTE.length)]!);
    setOpen(true);
  };

  const save = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    const body = { name: String(d.get('name')), description: String(d.get('description') ?? ''), color, exclusive: d.get('exclusive') === 'on' };
    setPending(true);
    try {
      if (editing) {
        const updated = await api.patch<Label & { scope: string }>(`${base}/labels/${editing.id}`, body);
        setLabels((ls) => ls.map((l) => (l.id === updated.id ? updated : l)));
      } else {
        const created = await api.post<Label & { scope: string }>(`${base}/labels`, body);
        setLabels((ls) => [...ls, created].sort((a, b) => a.name.localeCompare(b.name)));
      }
      setOpen(false);
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <div>
      <div className="mb-4 flex items-center justify-between">
        <h1 className="text-lg font-semibold">{t('labels')}</h1>
        {canEdit ? (
          <Button size="sm" onPress={() => openEditor(null)} data-testid="new-label">
            <Plus className="size-4" />
            {t('newLabel')}
          </Button>
        ) : null}
      </div>
      <Modal isOpen={open} onOpenChange={setOpen}>
        <Modal.Backdrop>
          <Modal.Container>
            <Modal.Dialog className="sm:max-w-md">
              <Modal.CloseTrigger />
              <Modal.Header>
                <Modal.Heading>{editing ? tc('edit') : t('newLabel')}</Modal.Heading>
              </Modal.Header>
              <Form onSubmit={save}>
                <Modal.Body className="flex flex-col gap-4">
                  <div className="flex min-h-8 items-center">
                    <LabelChip label={{ name: editing?.name ?? 'preview', color }} size="md" />
                  </div>
                  <TextField name="name" isRequired defaultValue={editing?.name} autoFocus>
                    <FieldLabel>{t('labelName')}</FieldLabel>
                    <Input placeholder="kind/bug" />
                  </TextField>
                  <TextField name="description" defaultValue={editing?.description}>
                    <FieldLabel>{tc('description')}</FieldLabel>
                    <Input />
                  </TextField>
                  <div>
                    <div className="mb-2 text-sm font-medium">{t('color')}</div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {PALETTE.map((c) => (
                        <button key={c} type="button" aria-label={c} onClick={() => setColor(c)} className={`size-6 rounded-full border ${color === c ? 'ring-2 ring-accent ring-offset-2 ring-offset-surface' : 'border-separator'}`} style={{ backgroundColor: c }} />
                      ))}
                      <input type="color" value={color} onChange={(e) => setColor(e.target.value)} aria-label={t('color')} className="size-7 cursor-pointer rounded bg-transparent" />
                    </div>
                  </div>
                  <Checkbox name="exclusive" defaultSelected={editing?.exclusive}>
                    <Checkbox.Content>
                      <Checkbox.Control>
                        <Checkbox.Indicator />
                      </Checkbox.Control>
                      {t('exclusive')}
                    </Checkbox.Content>
                  </Checkbox>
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
      {labels.length === 0 ? (
        <Empty icon={<Tag />} title={tc('emptyTitle')} />
      ) : (
        <ul className="divide-y divide-separator overflow-hidden rounded-2xl border border-separator bg-surface">
          {labels.map((l) => (
            <li key={l.id} className="grid grid-cols-[14rem_minmax(0,1fr)_auto] items-center gap-4 px-4 py-3" data-testid="label-row">
              <div>
                <LabelChip label={l} size="md" />
              </div>
              <span className="truncate text-sm text-muted">{l.description}</span>
              <div className="flex items-center gap-2 text-xs text-muted">
                <NextLink href={`/${owner}/${repo}/issues?labels=${encodeURIComponent(l.name)}`} className="hover:text-accent">
                  {t('issueCount', { count: l.numIssues ?? 0 })}
                </NextLink>
                {canEdit && l.scope !== 'org' ? (
                  <>
                    <Button isIconOnly size="sm" variant="ghost" aria-label={tc('edit')} onPress={() => openEditor(l)}>
                      <Pencil className="size-4" />
                    </Button>
                    <Confirm
                      trigger={
                        <Button isIconOnly size="sm" variant="ghost" aria-label={tc('delete')}>
                          <TrashBin className="size-4 text-danger" />
                        </Button>
                      }
                      title={`${tc('delete')} ${l.name}?`}
                      confirmLabel={tc('delete')}
                      onConfirm={async () => {
                        try {
                          await api.del(`${base}/labels/${l.id}`);
                          setLabels((ls) => ls.filter((x) => x.id !== l.id));
                        } catch (err) {
                          toast.danger(errorMessage(err));
                        }
                      }}
                    />
                  </>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
