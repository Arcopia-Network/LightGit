'use client';

import { Button, Chip, Form, Input, Label, ListBox, Modal, Select, TextField, toast } from '@heroui/react';
import { Play, TriangleExclamation, CodeCommit, BranchesDown } from '@gravity-ui/icons';
import NextLink from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '@/lib/api';
import type { ActionRun, Workflow } from '@/lib/types';
import { StatusIcon } from '@/components/repo/status-icon';
import { RelativeTime, formatDuration } from '@/components/ui/time';
import { Empty } from '@/components/ui/empty';
import { Stagger, StaggerItem } from '@/components/ui/motion';

function DispatchDialog({ owner, repo, workflow, defaultBranch }: { owner: string; repo: string; workflow: Workflow; defaultBranch: string }) {
  const t = useTranslations('actions');
  const tc = useTranslations('common');
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const inputs = Object.entries(workflow.dispatchInputs ?? {});
  const [choice, setChoice] = useState<Record<string, string>>(() => Object.fromEntries(inputs.map(([k, v]) => [k, v.default ?? v.options?.[0] ?? ''])));

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    const values: Record<string, string> = {};
    for (const [k, v] of inputs) values[k] = v.type === 'choice' || v.type === 'boolean' ? (choice[k] ?? '') : String(d.get(`input-${k}`) ?? '');
    setPending(true);
    try {
      const run = await api.post<ActionRun>(`/repos/${owner}/${repo}/actions/workflows/dispatch`, { workflow: workflow.path, ref: String(d.get('ref')), inputs: values });
      setOpen(false);
      router.push(`/${owner}/${repo}/actions/runs/${run.number}`);
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <Modal isOpen={open} onOpenChange={setOpen}>
      <Button size="sm" variant="secondary" data-testid="dispatch-open">
        <Play className="size-4" />
        {t('runWorkflow')}
      </Button>
      <Modal.Backdrop>
        <Modal.Container>
          <Modal.Dialog className="sm:max-w-md">
            <Modal.CloseTrigger />
            <Modal.Header>
              <Modal.Heading>{workflow.name}</Modal.Heading>
            </Modal.Header>
            <Form onSubmit={submit}>
              <Modal.Body className="flex flex-col gap-4">
                <TextField name="ref" defaultValue={defaultBranch} isRequired>
                  <Label>{t('useWorkflowFrom')}</Label>
                  <Input className="font-mono" />
                </TextField>
                {inputs.map(([key, def]) =>
                  def.type === 'choice' || def.type === 'boolean' ? (
                    <Select key={key} value={choice[key] ?? ''} onChange={(v) => setChoice((c) => ({ ...c, [key]: String(v) }))} isRequired={def.required}>
                      <Label>{def.description || key}</Label>
                      <Select.Trigger>
                        <Select.Value />
                        <Select.Indicator />
                      </Select.Trigger>
                      <Select.Popover>
                        <ListBox>
                          {(def.type === 'boolean' ? ['true', 'false'] : (def.options ?? [])).map((o) => (
                            <ListBox.Item key={o} id={o} textValue={o}>
                              {o}
                            </ListBox.Item>
                          ))}
                        </ListBox>
                      </Select.Popover>
                    </Select>
                  ) : (
                    <TextField key={key} name={`input-${key}`} defaultValue={def.default ?? ''} isRequired={def.required}>
                      <Label>{def.description || key}</Label>
                      <Input />
                    </TextField>
                  ),
                )}
              </Modal.Body>
              <Modal.Footer>
                <Button slot="close" variant="tertiary">
                  {tc('cancel')}
                </Button>
                <Button type="submit" isPending={pending} data-testid="dispatch-submit">
                  {t('dispatch')}
                </Button>
              </Modal.Footer>
            </Form>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}

export function RunList({ owner, repo, workflows, runs, total, selected, canDispatch, defaultBranch }: { owner: string; repo: string; workflows: Workflow[]; runs: ActionRun[]; total: number; selected: string | null; canDispatch: boolean; defaultBranch: string }) {
  const t = useTranslations('actions');
  const current = workflows.find((w) => w.path === selected) ?? null;
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[15rem_minmax(0,1fr)]">
      <nav className="flex flex-col gap-1 text-sm" aria-label={t('workflows')}>
        <h2 className="mb-1 text-xs font-semibold text-muted">{t('workflows')}</h2>
        <NextLink href={`/${owner}/${repo}/actions`} className={`rounded-lg px-3 py-1.5 hover:bg-default ${!selected ? 'bg-default font-semibold' : ''}`}>
          {t('allWorkflows')}
        </NextLink>
        {workflows.map((w) => (
          <NextLink key={w.path} href={`/${owner}/${repo}/actions?workflow=${encodeURIComponent(w.path)}`} className={`flex items-center gap-2 rounded-lg px-3 py-1.5 hover:bg-default ${selected === w.path ? 'bg-default font-semibold' : ''}`} title={w.error ?? w.path} data-testid="workflow-link">
            {w.valid ? null : <TriangleExclamation className="size-4 shrink-0 text-warning" />}
            <span className="truncate">{w.name}</span>
          </NextLink>
        ))}
      </nav>
      <div className="min-w-0">
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <h1 className="text-lg font-semibold">{current?.name ?? t('allWorkflows')}</h1>
          <span className="text-sm text-muted">{t('runs', { count: total })}</span>
          {current && !current.valid ? (
            <Chip color="warning" variant="soft" size="sm">
              {t('invalidWorkflow')}: {current.error}
            </Chip>
          ) : null}
          {current?.valid && current.triggers.includes('workflow_dispatch') && canDispatch ? (
            <div className="ml-auto">
              <DispatchDialog owner={owner} repo={repo} workflow={current} defaultBranch={defaultBranch} />
            </div>
          ) : null}
        </div>
        {runs.length === 0 ? (
          <Empty icon={<Play />} title={t('noRuns')} />
        ) : (
          <Stagger className="divide-y divide-separator overflow-hidden rounded-2xl border border-separator bg-surface">
            {runs.map((r) => (
              <StaggerItem key={r.id}>
                <div className="flex items-center gap-3 px-4 py-3" data-testid="run-row" data-status={r.status}>
                  <StatusIcon status={r.status} />
                  <div className="min-w-0 flex-1">
                    <NextLink href={`/${owner}/${repo}/actions/runs/${r.number}`} className="font-semibold hover:text-accent">
                      {r.name}
                    </NextLink>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-muted">
                      <span>#{r.number}</span>
                      <span>{r.event}</span>
                      {r.actor ? <span>{r.actor.username}</span> : null}
                      <span className="flex items-center gap-1">
                        <BranchesDown className="size-3" />
                        {r.headBranch}
                      </span>
                      <span className="flex items-center gap-1 font-mono">
                        <CodeCommit className="size-3" />
                        {r.headSha.slice(0, 7)}
                      </span>
                    </div>
                  </div>
                  <div className="text-right text-xs text-muted">
                    <RelativeTime date={r.createdAt} />
                    {r.durationMs ? <div>{formatDuration(r.durationMs)}</div> : null}
                  </div>
                </div>
              </StaggerItem>
            ))}
          </Stagger>
        )}
      </div>
    </div>
  );
}
