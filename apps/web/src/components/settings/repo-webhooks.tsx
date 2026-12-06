'use client';

import { Button, Checkbox, Chip, Form, Input, Label, ListBox, Modal, Select, Switch, TextField, toast } from '@heroui/react';
import { Plus, TrashBin, PaperPlane, ArrowRotateRight, ChevronDown, ChevronRight } from '@gravity-ui/icons';
import { useTranslations } from 'next-intl';
import useSWR, { mutate as globalMutate } from 'swr';
import { useState, type FormEvent } from 'react';
import { WEBHOOK_EVENTS } from '@lightgit/shared/enums';
import { api, errorMessage } from '@/lib/api';
import { Section } from './section';
import { Empty } from '@/components/ui/empty';
import { Confirm } from '@/components/ui/confirm';
import { RelativeTime } from '@/components/ui/time';
import { StatusIcon } from '@/components/repo/status-icon';

interface Hook {
  id: string;
  url: string;
  contentType: string;
  hasSecret: boolean;
  events: string[];
  branchFilter: string;
  isActive: boolean;
  kind: string;
  lastStatus: string;
  lastDeliveryAt: string | null;
}

interface Delivery {
  id: string;
  deliveryId: string;
  event: string;
  status: string;
  attempt: number;
  responseStatus: number | null;
  durationMs: number;
  errorMessage: string;
  createdAt: string;
  request?: { headers: Record<string, string>; body: string };
  response?: { headers: Record<string, string>; body: string };
}

function Deliveries({ base, hook, onChange }: { base: string; hook: Hook; onChange: () => void }) {
  const t = useTranslations('repoSettings');
  const tc = useTranslations('common');
  // Poll while any delivery is still in flight so results appear without a manual refresh
  const { data, mutate } = useSWR<{ data: Delivery[] }>(`${base}/${hook.id}/deliveries?limit=20`, {
    refreshInterval: (latest) => (latest?.data.some((d) => d.status === 'pending' || d.status === 'retrying') ? 1500 : 0),
    onSuccess: onChange,
  });
  const [open, setOpen] = useState<string | null>(null);
  const { data: detail } = useSWR<Delivery>(open ? `${base}/${hook.id}/deliveries/${open}` : null);
  return (
    <div className="mt-3 rounded-xl border border-separator">
      <div className="flex items-center justify-between border-b border-separator px-3 py-2 text-xs font-semibold text-muted">
        {t('recentDeliveries')}
        <Button isIconOnly size="sm" variant="ghost" aria-label={tc('refresh')} data-testid="refresh-deliveries" onPress={() => void mutate()}>
          <ArrowRotateRight className="size-3.5" />
        </Button>
      </div>
      <ul className="divide-y divide-separator text-sm">
        {(data?.data ?? []).map((d) => (
          <li key={d.id} data-testid="delivery-row" data-status={d.status}>
            <button type="button" className="flex w-full items-center gap-3 px-3 py-2 text-left hover:bg-default/50" onClick={() => setOpen(open === d.id ? null : d.id)}>
              {open === d.id ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              <StatusIcon status={d.status === 'success' ? 'success' : d.status === 'failed' ? 'failure' : 'in_progress'} />
              <code className="font-mono text-xs">{d.deliveryId.slice(0, 8)}</code>
              <Chip size="sm" variant="soft">
                {d.event}
              </Chip>
              <span className="text-xs text-muted">{d.responseStatus ?? d.errorMessage}</span>
              <span className="ml-auto text-xs text-muted">
                <RelativeTime date={d.createdAt} />
              </span>
            </button>
            {open === d.id && detail ? (
              <div className="grid grid-cols-1 gap-3 border-t border-separator bg-default/30 p-3 text-xs lg:grid-cols-2">
                <div>
                  <div className="mb-1 font-semibold">{t('request')}</div>
                  <pre className="max-h-64 overflow-auto rounded-lg bg-[var(--lg-code-bg)] p-2 font-mono">{Object.entries(detail.request?.headers ?? {}).map(([k, v]) => `${k}: ${v}`).join('\n')}{'\n\n'}{prettyJson(detail.request?.body ?? '')}</pre>
                </div>
                <div>
                  <div className="mb-1 font-semibold">
                    {t('response')} {detail.responseStatus ?? ''}
                  </div>
                  <pre className="max-h-64 overflow-auto rounded-lg bg-[var(--lg-code-bg)] p-2 font-mono">{Object.entries(detail.response?.headers ?? {}).map(([k, v]) => `${k}: ${v}`).join('\n')}{'\n\n'}{detail.response?.body ?? detail.errorMessage}</pre>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  className="justify-self-start"
                  onPress={async () => {
                    try {
                      await api.post(`${base}/${hook.id}/deliveries/${d.id}/redeliver`);
                      await mutate();
                    } catch (err) {
                      toast.danger(errorMessage(err));
                    }
                  }}
                  data-testid="redeliver"
                >
                  {t('redeliver')}
                </Button>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

function prettyJson(s: string) {
  try {
    return JSON.stringify(JSON.parse(s), null, 2);
  } catch {
    return s;
  }
}

/** Webhook management; `scopeBase` is the API prefix (repo, org or admin) */
export function WebhooksSettings({ owner, repo, scopeBase }: { owner?: string; repo?: string; isOrg?: boolean; scopeBase?: string }) {
  const t = useTranslations('repoSettings');
  const tc = useTranslations('common');
  const base = scopeBase ?? `/repos/${owner}/${repo}/webhooks`;
  const { data, mutate } = useSWR<Hook[]>(base);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Hook | null>(null);
  const [events, setEvents] = useState<Set<string>>(new Set(['push']));
  const [kind, setKind] = useState('gitea');
  const [contentType, setContentType] = useState('json');
  const [active, setActive] = useState(true);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const openEditor = (h: Hook | null) => {
    setEditing(h);
    setEvents(new Set(h?.events ?? ['push']));
    setKind(h?.kind ?? 'gitea');
    setContentType(h?.contentType ?? 'json');
    setActive(h?.isActive ?? true);
    setOpen(true);
  };

  const save = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    const secret = String(d.get('secret') ?? '');
    const body = { url: String(d.get('url')), contentType, events: [...events], branchFilter: String(d.get('branchFilter') ?? ''), isActive: active, kind, ...(secret || !editing ? { secret } : {}) };
    setPending(true);
    try {
      if (editing) await api.patch(`${base}/${editing.id}`, body);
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
      title={t('webhooks')}
      actions={
        <Button size="sm" onPress={() => openEditor(null)} data-testid="add-webhook">
          <Plus className="size-4" />
          {t('newWebhook')}
        </Button>
      }
    >
      <Modal isOpen={open} onOpenChange={setOpen}>
        <Modal.Backdrop>
          <Modal.Container>
            <Modal.Dialog className="sm:max-w-xl">
              <Modal.CloseTrigger />
              <Modal.Header>
                <Modal.Heading>{editing ? editing.url : t('newWebhook')}</Modal.Heading>
              </Modal.Header>
              <Form onSubmit={save}>
                <Modal.Body className="flex flex-col gap-4">
                  <TextField name="url" isRequired defaultValue={editing?.url} autoFocus>
                    <Label>{t('payloadUrl')}</Label>
                    <Input type="url" placeholder="https://example.com/hooks/lightgit" />
                  </TextField>
                  <div className="grid grid-cols-2 gap-3">
                    <Select value={contentType} onChange={(v) => setContentType(String(v))}>
                      <Label>{t('contentType')}</Label>
                      <Select.Trigger>
                        <Select.Value />
                        <Select.Indicator />
                      </Select.Trigger>
                      <Select.Popover>
                        <ListBox>
                          <ListBox.Item id="json" textValue="application/json">application/json</ListBox.Item>
                          <ListBox.Item id="form" textValue="application/x-www-form-urlencoded">application/x-www-form-urlencoded</ListBox.Item>
                        </ListBox>
                      </Select.Popover>
                    </Select>
                    <Select value={kind} onChange={(v) => setKind(String(v))}>
                      <Label>{t('kind')}</Label>
                      <Select.Trigger>
                        <Select.Value />
                        <Select.Indicator />
                      </Select.Trigger>
                      <Select.Popover>
                        <ListBox>
                          {['gitea', 'github', 'slack', 'discord', 'custom'].map((k) => (
                            <ListBox.Item key={k} id={k} textValue={k}>
                              {k}
                            </ListBox.Item>
                          ))}
                        </ListBox>
                      </Select.Popover>
                    </Select>
                  </div>
                  <TextField name="secret" type="password">
                    <Label>{t('secret')}</Label>
                    <Input placeholder={editing?.hasSecret ? '••••••••' : ''} autoComplete="new-password" />
                  </TextField>
                  <TextField name="branchFilter" defaultValue={editing?.branchFilter}>
                    <Label>{t('branchFilter')}</Label>
                    <Input placeholder="main, release/*" className="font-mono" />
                  </TextField>
                  <div>
                    <div className="mb-2 text-sm font-medium">{t('events')}</div>
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                      {WEBHOOK_EVENTS.map((ev) => (
                        <Checkbox
                          key={ev}
                          isSelected={events.has(ev)}
                          onChange={(v) => {
                            const next = new Set(events);
                            if (v) next.add(ev);
                            else next.delete(ev);
                            setEvents(next);
                          }}
                        >
                          <Checkbox.Content>
                            <Checkbox.Control>
                              <Checkbox.Indicator />
                            </Checkbox.Control>
                            <span className="font-mono text-xs">{ev}</span>
                          </Checkbox.Content>
                        </Checkbox>
                      ))}
                    </div>
                  </div>
                  <Switch isSelected={active} onChange={setActive}>
                    <Switch.Content>
                      <Switch.Control>
                        <Switch.Thumb />
                      </Switch.Control>
                      {t('active')}
                    </Switch.Content>
                  </Switch>
                </Modal.Body>
                <Modal.Footer>
                  <Button slot="close" variant="tertiary">
                    {tc('cancel')}
                  </Button>
                  <Button type="submit" isPending={pending} isDisabled={events.size === 0} data-testid="save-webhook">
                    {tc('save')}
                  </Button>
                </Modal.Footer>
              </Form>
            </Modal.Dialog>
          </Modal.Container>
        </Modal.Backdrop>
      </Modal>
      {!data?.length ? (
        <Empty title={t('webhooks')} className="py-8" />
      ) : (
        <ul className="flex flex-col gap-3">
          {data.map((h) => (
            <li key={h.id} className="rounded-xl border border-separator p-3" data-testid="webhook-row">
              <div className="flex flex-wrap items-center gap-2">
                <span data-testid="webhook-status" data-status={h.lastStatus || 'none'}>
                  {/* lastStatus is "ok" | "fail" | "" (never delivered) */}
                  <StatusIcon status={h.lastStatus === 'ok' ? 'success' : h.lastStatus === 'fail' ? 'failure' : 'queued'} />
                </span>
                <button type="button" className="min-w-0 flex-1 truncate text-left font-mono text-sm hover:text-accent" onClick={() => setExpanded(expanded === h.id ? null : h.id)}>
                  {h.url}
                </button>
                {!h.isActive ? (
                  <Chip size="sm" variant="soft">
                    {t('inactive')}
                  </Chip>
                ) : null}
                <span className="text-xs text-muted">{h.events.join(', ')}</span>
                <Button
                  size="sm"
                  variant="ghost"
                  onPress={async () => {
                    try {
                      await api.post(`${base}/${h.id}/test`);
                      toast.success(t('testDelivery'));
                      setExpanded(h.id);
                      await globalMutate(`${base}/${h.id}/deliveries?limit=20`);
                    } catch (err) {
                      toast.danger(errorMessage(err));
                    }
                  }}
                  data-testid="test-webhook"
                >
                  <PaperPlane className="size-4" />
                  {t('testDelivery')}
                </Button>
                <Button size="sm" variant="ghost" onPress={() => openEditor(h)}>
                  {tc('edit')}
                </Button>
                <Confirm
                  trigger={
                    <Button isIconOnly size="sm" variant="ghost" aria-label={tc('delete')}>
                      <TrashBin className="size-4 text-danger" />
                    </Button>
                  }
                  title={`${tc('delete')} ${h.url}?`}
                  confirmLabel={tc('delete')}
                  onConfirm={async () => {
                    await api.del(`${base}/${h.id}`);
                    await mutate();
                  }}
                />
              </div>
              {expanded === h.id ? <Deliveries base={base} hook={h} onChange={() => void mutate()} /> : null}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}
