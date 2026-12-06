'use client';

import { Button, Chip, Form, Input, Label, TextArea, TextField, toast } from '@heroui/react';
import { Lock, TrashBin, Server, Key } from '@gravity-ui/icons';
import { useTranslations } from 'next-intl';
import useSWR from 'swr';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '@/lib/api';
import { Section } from './section';
import { RelativeTime } from '@/components/ui/time';
import { CopyButton } from '@/components/ui/copy-button';
import { Confirm } from '@/components/ui/confirm';

interface Secret {
  name: string;
  updatedAt: string;
}
interface Variable {
  name: string;
  value: string;
  updatedAt: string;
}
interface Runner {
  id: string;
  name: string;
  status: string;
  labels: string[];
  executor: string;
  lastSeenAt: string | null;
}

function NameValueForm({ onSubmit, secret }: { onSubmit: (name: string, value: string) => Promise<void>; secret: boolean }) {
  const t = useTranslations('actions');
  const [pending, setPending] = useState(false);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const d = new FormData(form);
    setPending(true);
    try {
      await onSubmit(String(d.get('name')).toUpperCase(), String(d.get('value')));
      form.reset();
    } finally {
      setPending(false);
    }
  };
  return (
    <Form onSubmit={submit} className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-[14rem_minmax(0,1fr)_auto] sm:items-end">
      <TextField name="name" isRequired>
        <Label>{t('secretName')}</Label>
        <Input className="font-mono uppercase" pattern="[A-Za-z_][A-Za-z0-9_]*" />
      </TextField>
      <TextField name="value" isRequired>
        <Label>{t('secretValue')}</Label>
        {secret ? <TextArea rows={1} className="font-mono" /> : <Input className="font-mono" />}
      </TextField>
      <Button type="submit" isPending={pending}>
        {secret ? t('newSecret') : t('newVariable')}
      </Button>
    </Form>
  );
}

export function ActionsSettings({ owner, repo }: { owner: string; repo: string; isOrg: boolean }) {
  const t = useTranslations('actions');
  const tc = useTranslations('common');
  const base = `/repos/${owner}/${repo}/actions`;
  const secrets = useSWR<Secret[]>(`${base}/secrets`);
  const variables = useSWR<Variable[]>(`${base}/variables`);
  const runners = useSWR<Runner[]>(`${base}/runners`);
  const [token, setToken] = useState<string | null>(null);
  const call = async (fn: () => Promise<unknown>, after: () => unknown) => {
    try {
      await fn();
      await after();
    } catch (err) {
      toast.danger(errorMessage(err));
      throw err;
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <Section title={t('secrets')} description={t('secretsHelp')}>
        {secrets.data?.length ? (
          <ul className="divide-y divide-separator rounded-xl border border-separator">
            {(secrets.data ?? []).map((s) => (
              <li key={s.name} className="flex items-center gap-3 px-3 py-2" data-testid="secret-row">
                <Lock className="size-4 text-muted" />
                <code className="flex-1 font-mono text-sm">{s.name}</code>
                <RelativeTime date={s.updatedAt} className="text-xs text-muted" />
                <Confirm
                  trigger={
                    <Button isIconOnly size="sm" variant="ghost" aria-label={tc('delete')}>
                      <TrashBin className="size-4 text-danger" />
                    </Button>
                  }
                  title={`${tc('delete')} ${s.name}?`}
                  confirmLabel={tc('delete')}
                  onConfirm={() => call(() => api.del(`${base}/secrets/${s.name}`), () => secrets.mutate())}
                />
              </li>
            ))}
          </ul>
        ) : (
          <p className="rounded-xl border border-dashed border-separator px-3 py-4 text-center text-sm text-muted" data-testid="secrets-empty">{t('secretsEmpty')}</p>
        )}
        <NameValueForm secret onSubmit={(name, value) => call(() => api.put(`${base}/secrets/${name}`, { value }), () => secrets.mutate())} />
      </Section>
      <Section title={t('variables')}>
        {variables.data?.length ? (
          <ul className="divide-y divide-separator rounded-xl border border-separator">
            {(variables.data ?? []).map((v) => (
              <li key={v.name} className="flex items-center gap-3 px-3 py-2" data-testid="variable-row">
                <code className="w-48 font-mono text-sm">{v.name}</code>
                <code className="flex-1 truncate font-mono text-xs text-muted">{v.value}</code>
                <Button isIconOnly size="sm" variant="ghost" aria-label={tc('delete')} onPress={() => void call(() => api.del(`${base}/variables/${v.name}`), () => variables.mutate())}>
                  <TrashBin className="size-4 text-danger" />
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="rounded-xl border border-dashed border-separator px-3 py-4 text-center text-sm text-muted" data-testid="variables-empty">{t('variablesEmpty')}</p>
        )}
        <NameValueForm secret={false} onSubmit={(name, value) => call(() => api.put(`${base}/variables/${name}`, { value }), () => variables.mutate())} />
      </Section>
      <Section
        title={t('runners')}
        actions={
          <Button
            size="sm"
            variant="secondary"
            onPress={async () => {
              try {
                setToken((await api.post<{ token: string }>(`${base}/runners/registration-token`)).token);
              } catch (err) {
                toast.danger(errorMessage(err));
              }
            }}
          >
            <Key className="size-4" />
            {t('createToken')}
          </Button>
        }
      >
        {token ? (
          <div className="mb-4 flex items-center gap-2 rounded-xl bg-[var(--lg-code-bg)] p-3 font-mono text-xs">
            <span className="flex-1 break-all">lightgit-runner register --url {typeof window !== 'undefined' ? window.location.origin : ''} --token {token}</span>
            <CopyButton value={token} />
          </div>
        ) : null}
        {runners.data?.length ? (
          <ul className="divide-y divide-separator rounded-xl border border-separator">
            {(runners.data ?? []).map((r) => (
              <li key={r.id} className="flex items-center gap-3 px-3 py-2" data-testid="runner-row">
                <Server className="size-4 text-muted" />
                <span className="font-semibold">{r.name}</span>
                <Chip size="sm" variant="soft" color={r.status === 'offline' ? 'default' : r.status === 'active' ? 'warning' : 'success'}>
                  {r.status === 'offline' ? t('runnerOffline') : r.status === 'active' ? t('runnerActive') : t('runnerIdle')}
                </Chip>
                <span className="flex-1 truncate text-xs text-muted">
                  {r.executor} · {r.labels.join(', ')}
                </span>
                {r.lastSeenAt ? <RelativeTime date={r.lastSeenAt} className="text-xs text-muted" /> : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="rounded-xl border border-dashed border-separator px-3 py-4 text-center text-sm text-muted" data-testid="runners-empty">{t('runnersEmpty')}</p>
        )}
      </Section>
    </div>
  );
}
