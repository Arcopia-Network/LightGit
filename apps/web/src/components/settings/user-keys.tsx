'use client';

import { Button, Checkbox, Form, Input, Label, TextArea, TextField, toast } from '@heroui/react';
import { Key, Lock, TrashBin, ArrowRotateRight } from '@gravity-ui/icons';
import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '@/lib/api';
import { Section } from './section';
import { Confirm } from '@/components/ui/confirm';
import { RelativeTime } from '@/components/ui/time';
import { Empty } from '@/components/ui/empty';
import type { SettingsData } from './user-settings';

type Section_ = 'ssh' | 'gpg' | 'tokens' | 'sessions';

/** Scope ids that have a human-readable label in the `tokens` namespace */
const SCOPE_KEYS: Partial<Record<string, 'repo:read' | 'repo:write' | 'repo:admin' | 'user:read' | 'user:write' | 'org:admin' | 'issue:write' | 'pull:write' | 'package:write' | 'actions:write' | 'admin:site'>> = {
  'repo:read': 'repo:read',
  'repo:write': 'repo:write',
  'repo:admin': 'repo:admin',
  'user:read': 'user:read',
  'user:write': 'user:write',
  'org:admin': 'org:admin',
  'issue:write': 'issue:write',
  'pull:write': 'pull:write',
  'package:write': 'package:write',
  'actions:write': 'actions:write',
  'admin:site': 'admin:site',
};

/** SSH keys, GPG keys, personal access tokens and signed-in sessions */
export function KeysSection({ section, data, scopes }: { section: Section_; data: SettingsData; scopes: string[] }) {
  switch (section) {
    case 'ssh':
      return <SshKeys keys={data.sshKeys ?? []} />;
    case 'gpg':
      return <GpgKeys keys={data.gpgKeys ?? []} />;
    case 'tokens':
      return <Tokens tokens={data.tokens ?? []} scopes={scopes} />;
    case 'sessions':
      return <Sessions sessions={data.sessions ?? []} />;
  }
}

function SshKeys({ keys }: { keys: NonNullable<SettingsData['sshKeys']> }) {
  const t = useTranslations('settings');
  const tc = useTranslations('common');
  const router = useRouter();
  const [rows, setRows] = useState(keys);
  const [pending, setPending] = useState(false);
  const add = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const d = new FormData(form);
    setPending(true);
    try {
      await api.post('/user/keys/ssh', { title: String(d.get('title')), content: String(d.get('content')) });
      form.reset();
      router.refresh();
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="flex flex-col gap-6">
      <Section title={t('sshKeys')}>
        {rows.length ? (
          <ul className="divide-y divide-separator rounded-xl border border-separator" data-testid="ssh-key-rows">
            {rows.map((k) => (
              <li key={k.id} className="flex items-center gap-3 px-3 py-2">
                <Key className="size-4 text-muted" />
                <div className="min-w-0 flex-1">
                  <div className="font-semibold">{k.title}</div>
                  <div className="truncate font-mono text-xs text-muted">{k.fingerprint}</div>
                  <div className="text-xs text-muted">
                    {k.keyType} {k.bits} · {k.lastUsedAt ? <RelativeTime date={k.lastUsedAt} /> : tc('never')}
                  </div>
                </div>
                <Confirm
                  trigger={
                    <Button isIconOnly size="sm" variant="ghost" aria-label={tc('delete')} data-testid="delete-ssh-key">
                      <TrashBin className="size-4 text-danger" />
                    </Button>
                  }
                  title={`${tc('delete')} ${k.title}?`}
                  confirmLabel={tc('delete')}
                  onConfirm={async () => {
                    await api.del(`/user/keys/ssh/${k.id}`);
                    setRows(rows.filter((x) => x.id !== k.id));
                  }}
                />
              </li>
            ))}
          </ul>
        ) : (
          <Empty icon={<Key />} title={t('sshKeys')} className="py-8" />
        )}
      </Section>
      <Section title={t('newSshKey')}>
        <Form onSubmit={add} className="flex flex-col gap-4">
          <TextField name="title" isRequired>
            <Label>{t('keyTitle')}</Label>
            <Input data-testid="ssh-title" />
          </TextField>
          <TextField name="content" isRequired>
            <Label>{t('keyContent')}</Label>
            <TextArea rows={4} className="font-mono text-xs" placeholder={t('sshKeyHelp')} data-testid="ssh-content" />
          </TextField>
          <Button type="submit" className="self-start" isPending={pending} data-testid="add-ssh-key">
            {t('newSshKey')}
          </Button>
        </Form>
      </Section>
    </div>
  );
}

function GpgKeys({ keys }: { keys: NonNullable<SettingsData['gpgKeys']> }) {
  const t = useTranslations('settings');
  const tc = useTranslations('common');
  const router = useRouter();
  const [rows, setRows] = useState(keys);
  const [pending, setPending] = useState(false);
  const add = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    setPending(true);
    try {
      await api.post('/user/keys/gpg', { publicKeyArmored: String(new FormData(form).get('publicKeyArmored')) });
      form.reset();
      router.refresh();
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="flex flex-col gap-6">
      <Section title={t('gpgKeys')}>
        {rows.length ? (
          <ul className="divide-y divide-separator rounded-xl border border-separator" data-testid="gpg-key-rows">
            {rows.map((k) => (
              <li key={k.id} className="flex items-center gap-3 px-3 py-2">
                <Lock className="size-4 text-muted" />
                <div className="min-w-0 flex-1">
                  <div className="font-semibold">{k.emails.join(', ') || k.keyId}</div>
                  <div className="truncate font-mono text-xs text-muted">
                    {t('keyId')}: {k.keyId}
                  </div>
                  <div className="text-xs text-muted">{k.canSign ? t('gpgKeyHelp') : null}</div>
                </div>
                {k.verified ? <span className="rounded-full bg-success/10 px-2 py-0.5 text-xs text-success">{t('verified')}</span> : null}
                <Confirm
                  trigger={
                    <Button isIconOnly size="sm" variant="ghost" aria-label={tc('delete')} data-testid="delete-gpg-key">
                      <TrashBin className="size-4 text-danger" />
                    </Button>
                  }
                  title={`${tc('delete')} ${k.keyId}?`}
                  confirmLabel={tc('delete')}
                  onConfirm={async () => {
                    await api.del(`/user/keys/gpg/${k.id}`);
                    setRows(rows.filter((x) => x.id !== k.id));
                  }}
                />
              </li>
            ))}
          </ul>
        ) : (
          <Empty icon={<Lock />} title={t('gpgKeys')} className="py-8" />
        )}
      </Section>
      <Section title={t('newGpgKey')}>
        <Form onSubmit={add} className="flex flex-col gap-4">
          <TextField name="publicKeyArmored" isRequired>
            <Label>{t('keyContent')}</Label>
            <TextArea rows={6} className="font-mono text-xs" placeholder={t('gpgKeyHelp')} data-testid="gpg-content" />
          </TextField>
          <Button type="submit" className="self-start" isPending={pending} data-testid="add-gpg-key">
            {t('newGpgKey')}
          </Button>
        </Form>
      </Section>
    </div>
  );
}

function Tokens({ tokens, scopes }: { tokens: NonNullable<SettingsData['tokens']>; scopes: string[] }) {
  const t = useTranslations('settings');
  const tscope = useTranslations('tokens');
  const tc = useTranslations('common');
  const router = useRouter();
  const [rows, setRows] = useState(tokens);
  const [created, setCreated] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set(['repo:read']));
  const [pending, setPending] = useState(false);
  // Unknown scopes (a newer server) fall back to the raw scope id
  const label = (scope: string) => {
    const key = SCOPE_KEYS[scope];
    return key ? tscope(key) : scope;
  };

  const create = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const d = new FormData(form);
    setPending(true);
    try {
      const r = await api.post<{ token: string }>('/user/tokens', {
        name: String(d.get('name')),
        scopes: [...chosen],
        expiresInDays: Number(d.get('expiresInDays') ?? 0),
      });
      setCreated(r.token);
      form.reset();
      router.refresh();
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      {created ? (
        <div className="rounded-xl border border-accent/40 bg-accent/5 p-3" data-testid="new-token-box">
          <p className="mb-2 text-sm font-semibold">{t('tokenCreated')}</p>
          <code className="block break-all rounded-lg bg-[var(--lg-code-bg)] p-2 font-mono text-xs" data-testid="new-token-value">
            {created}
          </code>
        </div>
      ) : null}
      <Section title={t('tokens')}>
        {rows.length ? (
          <ul className="divide-y divide-separator rounded-xl border border-separator" data-testid="token-rows">
            {rows.map((tk) => (
              <li key={tk.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="font-semibold">{tk.name}</div>
                  <div className="font-mono text-xs text-muted">…{tk.tokenLast8}</div>
                  <div className="text-xs text-muted">
                    {tk.lastUsedAt ? <RelativeTime date={tk.lastUsedAt} /> : tc('never')} · {tk.expiresAt ? t('expires', { date: new Date(tk.expiresAt).toLocaleDateString() }) : t('noExpiry')}
                  </div>
                </div>
                <div className="flex flex-wrap gap-1">
                  {tk.scopes.map((s) => (
                    <span key={s} className="rounded-full bg-default px-2 py-0.5 font-mono text-[11px]">
                      {s}
                    </span>
                  ))}
                </div>
                <Confirm
                  trigger={
                    <Button isIconOnly size="sm" variant="ghost" aria-label={tc('delete')} data-testid="delete-token">
                      <TrashBin className="size-4 text-danger" />
                    </Button>
                  }
                  title={`${t('revoke')} ${tk.name}?`}
                  confirmLabel={t('revoke')}
                  onConfirm={async () => {
                    await api.del(`/user/tokens/${tk.id}`);
                    setRows(rows.filter((x) => x.id !== tk.id));
                  }}
                />
              </li>
            ))}
          </ul>
        ) : (
          <Empty icon={<Key />} title={t('tokens')} className="py-8" />
        )}
      </Section>
      <Section title={t('newToken')}>
        <Form onSubmit={create} className="flex flex-col gap-4">
          <TextField name="name" isRequired>
            <Label>{t('tokenName')}</Label>
            <Input data-testid="token-name" />
          </TextField>
          <TextField name="expiresInDays" defaultValue="30">
            <Label>{t('tokenExpiry')}</Label>
            <Input type="number" min={0} max={3650} className="w-40" />
          </TextField>
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1 text-sm font-medium">{t('tokenScopes')}</legend>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {scopes.map((s) => (
                <Checkbox
                  key={s}
                  isSelected={chosen.has(s)}
                  onChange={(v) => {
                    const next = new Set(chosen);
                    if (v) next.add(s);
                    else next.delete(s);
                    setChosen(next);
                  }}
                >
                  <Checkbox.Content>
                    <Checkbox.Control>
                      <Checkbox.Indicator />
                    </Checkbox.Control>
                    <span className="font-mono text-xs">{label(s)}</span>
                  </Checkbox.Content>
                </Checkbox>
              ))}
            </div>
          </fieldset>
          <Button type="submit" className="self-start" isPending={pending} isDisabled={chosen.size === 0} data-testid="create-token">
            {t('newToken')}
          </Button>
        </Form>
      </Section>
    </div>
  );
}

function Sessions({ sessions }: { sessions: NonNullable<SettingsData['sessions']> }) {
  const t = useTranslations('settings');
  const router = useRouter();
  const [rows, setRows] = useState(sessions);
  return (
    <Section title={t('sessions')}>
      <ul className="divide-y divide-separator rounded-xl border border-separator" data-testid="session-rows">
        {rows.map((s) => (
          <li key={s.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm">{s.userAgent || '-'}</div>
              <div className="text-xs text-muted">
                {s.ip} · <RelativeTime date={s.lastUsedAt} />
              </div>
            </div>
            {s.current ? <span className="rounded-full bg-success/10 px-2 py-0.5 text-xs text-success">{t('currentSession')}</span> : null}
            {!s.current ? (
              <Button
                size="sm"
                variant="ghost"
                data-testid="revoke-session"
                onPress={async () => {
                  try {
                    await api.del(`/auth/sessions/${s.id}`);
                    setRows(rows.filter((x) => x.id !== s.id));
                    router.refresh();
                  } catch (err) {
                    toast.danger(errorMessage(err));
                  }
                }}
              >
                <ArrowRotateRight className="size-4" />
                {t('revoke')}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </Section>
  );
}
