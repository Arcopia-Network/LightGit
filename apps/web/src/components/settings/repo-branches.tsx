'use client';

import { Button, Checkbox, Form, Input, Label, Modal, TextField, toast } from '@heroui/react';
import { Plus, Pencil, TrashBin, Shield } from '@gravity-ui/icons';
import { useTranslations } from 'next-intl';
import useSWR from 'swr';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '@/lib/api';
import { Section } from './section';
import { Empty } from '@/components/ui/empty';
import { Confirm } from '@/components/ui/confirm';

interface Rule {
  id: string;
  pattern: string;
  blockForcePush: boolean;
  blockDeletion: boolean;
  requirePullRequest: boolean;
  requiredApprovals: number;
  dismissStaleApprovals: boolean;
  requiredStatusChecks: string[];
  requireUpToDate: boolean;
  requireSignedCommits: boolean;
  requireLinearHistory: boolean;
  enforceForAdmins: boolean;
}

const FLAGS = ['blockForcePush', 'blockDeletion', 'requirePullRequest', 'dismissStaleApprovals', 'requireUpToDate', 'requireSignedCommits', 'requireLinearHistory', 'enforceForAdmins'] as const;
const LABEL_KEYS: Record<(typeof FLAGS)[number], string> = {
  blockForcePush: 'blockForcePush',
  blockDeletion: 'blockDeletion',
  requirePullRequest: 'requirePullRequest',
  dismissStaleApprovals: 'dismissStale',
  requireUpToDate: 'requireUpToDate',
  requireSignedCommits: 'requireSigned',
  requireLinearHistory: 'requireLinear',
  enforceForAdmins: 'enforceAdmins',
};

export function BranchesSettings({ owner, repo }: { owner: string; repo: string; isOrg: boolean }) {
  const t = useTranslations('repoSettings');
  const tc = useTranslations('common');
  const base = `/repos/${owner}/${repo}/branch-protections`;
  const { data, mutate } = useSWR<Rule[]>(base);
  const [editing, setEditing] = useState<Rule | null>(null);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);

  const save = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    const body: Record<string, unknown> = {
      pattern: String(d.get('pattern')),
      requiredApprovals: Number(d.get('requiredApprovals') || 0),
      requiredStatusChecks: String(d.get('requiredStatusChecks') ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    };
    for (const f of FLAGS) body[f] = d.get(f) === 'on';
    setPending(true);
    try {
      if (editing) await api.put(`${base}/${editing.id}`, body);
      else await api.post(base, body);
      setOpen(false);
      await mutate();
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <Section
      title={t('branches')}
      actions={
        <Button size="sm" onPress={() => { setEditing(null); setOpen(true); }} data-testid="add-rule">
          <Plus className="size-4" />
          {t('addRule')}
        </Button>
      }
    >
      <Modal isOpen={open} onOpenChange={setOpen}>
        <Modal.Backdrop>
          <Modal.Container>
            <Modal.Dialog className="sm:max-w-lg">
              <Modal.CloseTrigger />
              <Modal.Header>
                <Modal.Heading>{editing ? editing.pattern : t('addRule')}</Modal.Heading>
              </Modal.Header>
              <Form onSubmit={save}>
                <Modal.Body className="flex flex-col gap-3">
                  <TextField name="pattern" isRequired defaultValue={editing?.pattern ?? 'main'} autoFocus>
                    <Label>{t('pattern')}</Label>
                    <Input className="font-mono" />
                  </TextField>
                  {FLAGS.map((f) => (
                    <Checkbox key={f} name={f} defaultSelected={editing ? editing[f] : f === 'blockForcePush' || f === 'blockDeletion'}>
                      <Checkbox.Content>
                        <Checkbox.Control>
                          <Checkbox.Indicator />
                        </Checkbox.Control>
                        {t(LABEL_KEYS[f] as 'blockForcePush')}
                      </Checkbox.Content>
                    </Checkbox>
                  ))}
                  <TextField name="requiredApprovals" defaultValue={String(editing?.requiredApprovals ?? 0)}>
                    <Label>{t('requiredApprovals')}</Label>
                    <Input type="number" min={0} max={20} />
                  </TextField>
                  <TextField name="requiredStatusChecks" defaultValue={editing?.requiredStatusChecks.join(', ') ?? ''}>
                    <Label>{t('requiredChecks')}</Label>
                    <Input placeholder="CI (push), CI (pull_request)" />
                  </TextField>
                </Modal.Body>
                <Modal.Footer>
                  <Button slot="close" variant="tertiary">
                    {tc('cancel')}
                  </Button>
                  <Button type="submit" isPending={pending} data-testid="save-rule">
                    {tc('save')}
                  </Button>
                </Modal.Footer>
              </Form>
            </Modal.Dialog>
          </Modal.Container>
        </Modal.Backdrop>
      </Modal>
      {!data?.length ? (
        <Empty icon={<Shield />} title={t('branches')} className="py-8" />
      ) : (
        <ul className="divide-y divide-separator rounded-xl border border-separator">
          {data.map((r) => (
            <li key={r.id} className="flex items-center gap-3 px-3 py-2.5" data-testid="rule-row">
              <Shield className="size-4 text-muted" />
              <code className="font-mono text-sm font-semibold">{r.pattern}</code>
              <span className="flex-1 truncate text-xs text-muted">
                {FLAGS.filter((f) => r[f]).map((f) => t(LABEL_KEYS[f] as 'blockForcePush')).join(' · ')}
                {r.requiredApprovals ? ` · ${t('requiredApprovals')}: ${r.requiredApprovals}` : ''}
              </span>
              <Button isIconOnly size="sm" variant="ghost" aria-label={tc('edit')} onPress={() => { setEditing(r); setOpen(true); }}>
                <Pencil className="size-4" />
              </Button>
              <Confirm
                trigger={
                  <Button isIconOnly size="sm" variant="ghost" aria-label={tc('delete')}>
                    <TrashBin className="size-4 text-danger" />
                  </Button>
                }
                title={`${tc('delete')} ${r.pattern}?`}
                confirmLabel={tc('delete')}
                onConfirm={async () => {
                  await api.del(`${base}/${r.id}`);
                  await mutate();
                }}
              />
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}
