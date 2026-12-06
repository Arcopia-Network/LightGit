'use client';

import { Alert, Button, Card, Description, FieldError, Form, Input, Label, ListBox, Radio, RadioGroup, Select, Separator, Switch, TextField } from '@heroui/react';
import { CircleCheckFill, Database, Key, Person, Gear } from '@gravity-ui/icons';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useState, type FormEvent, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { api, errorMessage } from '@/lib/api';
import { RESERVED_NAMES } from '@lightgit/shared/enums';
import { ThemeMenu } from '@/components/layout/header';

type DbType = 'sqlite' | 'postgres' | 'mysql';

export interface SetupState {
  required: boolean;
  phase: 'database' | 'admin' | 'done';
  tokenSource: 'config' | 'log';
  database: {
    configured: boolean;
    locked: boolean;
    type: DbType | null;
    displayUrl: string | null;
    supportedTypes: DbType[];
    defaultPorts: Record<DbType, number>;
    defaultSqlitePath: string;
  };
  defaults: {
    appName: string;
    allowRegistration: boolean;
    requireEmailVerification: boolean;
    disableOrgCreation: boolean;
    baseUrl: string;
  };
}

type Step = 'token' | 'database' | 'admin' | 'site' | 'done';
const STEPS: Array<{ id: Step; icon: ReactNode; label: 'stepToken' | 'stepDatabase' | 'stepAdmin' | 'stepSite' | 'stepDone' }> = [
  { id: 'token', icon: <Key />, label: 'stepToken' },
  { id: 'database', icon: <Database />, label: 'stepDatabase' },
  { id: 'admin', icon: <Person />, label: 'stepAdmin' },
  { id: 'site', icon: <Gear />, label: 'stepSite' },
  { id: 'done', icon: <CircleCheckFill />, label: 'stepDone' },
];

function ErrorAlert({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <Alert status="danger">
      <Alert.Indicator />
      <Alert.Content>
        <Alert.Description>{message}</Alert.Description>
      </Alert.Content>
    </Alert>
  );
}

export function SetupWizard({ initial }: { initial: SetupState }) {
  const t = useTranslations('setup');
  const tc = useTranslations('common');
  const router = useRouter();
  const [state, setState] = useState(initial);
  const [step, setStep] = useState<Step>('token');
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  // database form
  const [dbType, setDbType] = useState<DbType>('sqlite');
  const [db, setDb] = useState({ path: initial.database.defaultSqlitePath, host: '127.0.0.1', port: '', name: 'lightgit', user: 'lightgit', password: '', sslMode: 'disable', schema: 'public' });
  const [createIfMissing, setCreateIfMissing] = useState(true);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  // admin + site
  const [admin, setAdmin] = useState({ username: '', email: '', fullName: '', password: '', confirm: '' });
  const [site, setSite] = useState({
    appName: initial.defaults.appName,
    allowRegistration: initial.defaults.allowRegistration,
    requireEmailVerification: initial.defaults.requireEmailVerification,
    disableOrgCreation: initial.defaults.disableOrgCreation,
  });
  const [doneUser, setDoneUser] = useState('');

  const run = async (fn: () => Promise<void>) => {
    setPending(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  const dbPayload = () =>
    dbType === 'sqlite'
      ? { type: dbType, path: db.path }
      : {
          type: dbType,
          host: db.host,
          port: db.port ? Number(db.port) : state.database.defaultPorts[dbType],
          name: db.name,
          user: db.user,
          password: db.password,
          sslMode: db.sslMode as 'disable',
          ...(dbType === 'postgres' ? { schema: db.schema } : {}),
        };

  const verifyToken = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await api.post('/setup/verify', { setupToken: token });
      const fresh = await api.get<SetupState>('/setup');
      setState(fresh);
      setStep(fresh.phase === 'admin' ? (fresh.database.configured ? 'admin' : 'database') : 'database');
      if (fresh.phase === 'admin') setStep('admin');
    });
  };

  const testDb = () =>
    run(async () => {
      setTestResult(null);
      const res = await api.post<{ ok: boolean; version?: string; message?: string }>('/setup/database/test', { setupToken: token, database: dbPayload() });
      setTestResult(res.ok ? { ok: true, text: t('connectionOk', { version: res.version ?? '' }) } : { ok: false, text: t('connectionFailed', { message: res.message ?? '' }) });
    });

  const connectDb = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await api.post('/setup/database', { setupToken: token, database: { ...dbPayload(), createIfMissing } });
      setState(await api.get<SetupState>('/setup'));
      setStep('admin');
    });
  };

  const toSite = (e: FormEvent) => {
    e.preventDefault();
    if (admin.password !== admin.confirm) {
      setError(t('passwordMismatch'));
      return;
    }
    // Reject reserved account names here instead of failing at the very end
    if ((RESERVED_NAMES as readonly string[]).includes(admin.username.trim().toLowerCase())) {
      setError(t('nameReserved'));
      return;
    }
    setError(null);
    setStep('site');
  };

  const finish = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const res = await api.post<{ user: { username: string } }>('/setup', {
        setupToken: token,
        admin: { username: admin.username, email: admin.email, password: admin.password, ...(admin.fullName ? { fullName: admin.fullName } : {}) },
        site,
      });
      setDoneUser(res.user.username);
      setStep('done');
    });
  };

  const activeIdx = STEPS.findIndex((s) => s.id === step);

  return (
    <div className="relative flex min-h-dvh flex-col items-center px-4 py-10">
      <div aria-hidden className="pointer-events-none absolute inset-0 -z-10 bg-[radial-gradient(70rem_35rem_at_50%_-15%,color-mix(in_oklch,var(--accent)_25%,transparent),transparent)]" />
      <div className="absolute right-4 top-4">
        <ThemeMenu />
      </div>
      <div className="mb-8 flex flex-col items-center gap-2 text-center">
        <img src="/favicon.svg" alt="" className="size-12" />
        <h1 className="text-2xl font-semibold tracking-tight">{t('title', { app: state.defaults.appName })}</h1>
        <p className="text-sm text-muted">{t('subtitle')}</p>
      </div>

      <ol className="mb-8 flex w-full max-w-xl items-center gap-2" aria-label={tc('setupProgress')}>
        {STEPS.map((s, i) => (
          <li key={s.id} className="flex flex-1 items-center gap-2">
            <div
              className={`flex size-8 shrink-0 items-center justify-center rounded-full border text-sm transition-colors [&>svg]:size-4 ${
                i < activeIdx ? 'border-accent bg-accent text-accent-foreground' : i === activeIdx ? 'border-accent text-accent' : 'border-separator text-muted'
              }`}
              aria-current={i === activeIdx ? 'step' : undefined}
              title={t(s.label)}
            >
              {s.icon}
            </div>
            {i < STEPS.length - 1 ? <div className={`h-px flex-1 transition-colors ${i < activeIdx ? 'bg-accent' : 'bg-separator'}`} /> : null}
          </li>
        ))}
      </ol>

      <Card className="w-full max-w-xl p-2">
        <AnimatePresence mode="wait">
          <motion.div key={step} initial={{ opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -12 }} transition={{ duration: 0.18 }}>
            {step === 'token' ? (
              <Form onSubmit={verifyToken} className="flex flex-col gap-4 p-4" data-testid="setup-token">
                <h2 className="text-lg font-semibold">{t('stepToken')}</h2>
                <p className="text-sm text-muted">{state.tokenSource === 'config' ? t('tokenHelpConfig') : t('tokenHelpLog')}</p>
                <ErrorAlert message={error} />
                <TextField value={token} onChange={setToken} isRequired autoFocus name="setupToken">
                  <Label>{t('tokenLabel')}</Label>
                  <Input className="font-mono" autoComplete="off" />
                </TextField>
                <Button type="submit" isPending={pending} className="self-end">
                  {t('verify')}
                </Button>
              </Form>
            ) : null}

            {step === 'database' ? (
              <div className="flex flex-col gap-4 p-4" data-testid="setup-database">
                <h2 className="text-lg font-semibold">{t('stepDatabase')}</h2>
                {state.database.configured ? (
                  <>
                    <Alert status={state.database.locked ? 'accent' : 'success'}>
                      <Alert.Indicator />
                      <Alert.Content>
                        <Alert.Description>{state.database.locked ? t('databaseLocked') : t('databaseConfigured', { type: state.database.type ?? '', url: state.database.displayUrl ?? '' })}</Alert.Description>
                      </Alert.Content>
                    </Alert>
                    <Button className="self-end" onPress={() => setStep('admin')}>
                      {tc('next')}
                    </Button>
                  </>
                ) : (
                  <Form onSubmit={connectDb} className="flex flex-col gap-4">
                    <ErrorAlert message={error} />
                    <RadioGroup value={dbType} onChange={(v) => { setDbType(v as DbType); setTestResult(null); }} name="dbType">
                      <Label>{t('databaseType')}</Label>
                      {state.database.supportedTypes.map((type) => (
                        <Radio key={type} value={type}>
                          <Radio.Content>
                            <Radio.Control>
                              <Radio.Indicator />
                            </Radio.Control>
                            {t(type)}
                          </Radio.Content>
                        </Radio>
                      ))}
                    </RadioGroup>
                    <Separator />
                    {dbType === 'sqlite' ? (
                      <TextField value={db.path} onChange={(v) => setDb({ ...db, path: v })} isRequired>
                        <Label>{t('sqlitePath')}</Label>
                        <Input className="font-mono" />
                      </TextField>
                    ) : (
                      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                        <TextField className="sm:col-span-2" value={db.host} onChange={(v) => setDb({ ...db, host: v })} isRequired>
                          <Label>{t('host')}</Label>
                          <Input />
                        </TextField>
                        <TextField value={db.port} onChange={(v) => setDb({ ...db, port: v.replace(/\D/g, '') })}>
                          <Label>{t('port')}</Label>
                          <Input placeholder={String(state.database.defaultPorts[dbType])} inputMode="numeric" />
                        </TextField>
                        <TextField value={db.name} onChange={(v) => setDb({ ...db, name: v })} isRequired>
                          <Label>{t('databaseName')}</Label>
                          <Input />
                        </TextField>
                        <TextField value={db.user} onChange={(v) => setDb({ ...db, user: v })} isRequired>
                          <Label>{t('user')}</Label>
                          <Input autoComplete="off" />
                        </TextField>
                        <TextField value={db.password} onChange={(v) => setDb({ ...db, password: v })} type="password">
                          <Label>{t('password')}</Label>
                          <Input autoComplete="new-password" />
                        </TextField>
                        <Select value={db.sslMode} onChange={(v) => setDb({ ...db, sslMode: String(v) })} className={dbType === 'postgres' ? '' : 'sm:col-span-3'}>
                          <Label>{t('sslMode')}</Label>
                          <Select.Trigger>
                            <Select.Value />
                            <Select.Indicator />
                          </Select.Trigger>
                          <Select.Popover>
                            <ListBox>
                              {['disable', 'prefer', 'require', 'verify-full'].map((m) => (
                                <ListBox.Item key={m} id={m} textValue={m}>
                                  {m}
                                </ListBox.Item>
                              ))}
                            </ListBox>
                          </Select.Popover>
                        </Select>
                        {dbType === 'postgres' ? (
                          <TextField className="sm:col-span-2" value={db.schema} onChange={(v) => setDb({ ...db, schema: v })}>
                            <Label>{t('pgSchema')}</Label>
                            <Input />
                          </TextField>
                        ) : null}
                        <Switch isSelected={createIfMissing} onChange={setCreateIfMissing} className="sm:col-span-3">
                          <Switch.Content>
                            <Switch.Control>
                              <Switch.Thumb />
                            </Switch.Control>
                            {t('createIfMissing')}
                          </Switch.Content>
                        </Switch>
                      </div>
                    )}
                    {testResult ? (
                      <Alert status={testResult.ok ? 'success' : 'danger'}>
                        <Alert.Indicator />
                        <Alert.Content>
                          <Alert.Description data-testid="db-test-result">{testResult.text}</Alert.Description>
                        </Alert.Content>
                      </Alert>
                    ) : null}
                    <div className="flex justify-end gap-2">
                      <Button variant="secondary" onPress={() => void testDb()} isDisabled={pending}>
                        {t('testConnection')}
                      </Button>
                      <Button type="submit" isPending={pending} data-testid="db-connect">
                        {pending ? t('connecting') : t('connect')}
                      </Button>
                    </div>
                  </Form>
                )}
              </div>
            ) : null}

            {step === 'admin' ? (
              <Form onSubmit={toSite} className="flex flex-col gap-4 p-4" data-testid="setup-admin">
                <h2 className="text-lg font-semibold">{t('stepAdmin')}</h2>
                <p className="text-sm text-muted">{t('adminHelp')}</p>
                <ErrorAlert message={error} />
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <TextField name="username" value={admin.username} onChange={(v) => setAdmin({ ...admin, username: v })} isRequired autoFocus>
                    <Label>{t('username')}</Label>
                    <Input autoComplete="username" pattern="[A-Za-z0-9][A-Za-z0-9._\-]{0,98}" />
                    <FieldError />
                  </TextField>
                  <TextField name="email" type="email" value={admin.email} onChange={(v) => setAdmin({ ...admin, email: v })} isRequired>
                    <Label>{t('email')}</Label>
                    <Input autoComplete="email" />
                    <FieldError />
                  </TextField>
                  <TextField name="fullName" className="sm:col-span-2" value={admin.fullName} onChange={(v) => setAdmin({ ...admin, fullName: v })}>
                    <Label>{t('fullName')}</Label>
                    <Input autoComplete="name" />
                  </TextField>
                  <TextField name="password" type="password" value={admin.password} onChange={(v) => setAdmin({ ...admin, password: v })} isRequired minLength={8}>
                    <Label>{t('password')}</Label>
                    <Input autoComplete="new-password" />
                    <FieldError />
                  </TextField>
                  <TextField
                    name="confirm"
                    type="password"
                    value={admin.confirm}
                    onChange={(v) => setAdmin({ ...admin, confirm: v })}
                    isRequired
                    validate={(v) => (v && v !== admin.password ? t('passwordMismatch') : null)}
                  >
                    <Label>{t('confirmPassword')}</Label>
                    <Input autoComplete="new-password" />
                    <FieldError />
                  </TextField>
                </div>
                <Button type="submit" className="self-end">
                  {tc('next')}
                </Button>
              </Form>
            ) : null}

            {step === 'site' ? (
              <Form onSubmit={finish} className="flex flex-col gap-4 p-4" data-testid="setup-site">
                <h2 className="text-lg font-semibold">{t('stepSite')}</h2>
                <ErrorAlert message={error} />
                <TextField name="appName" value={site.appName} onChange={(v) => setSite({ ...site, appName: v })} isRequired>
                  <Label>{t('siteName')}</Label>
                  <Input />
                </TextField>
                {(
                  [
                    ['allowRegistration', t('allowRegistration')],
                    ['requireEmailVerification', t('requireEmailVerification')],
                    ['disableOrgCreation', t('disableOrgCreation')],
                  ] as const
                ).map(([key, label]) => (
                  <Switch key={key} isSelected={site[key]} onChange={(v) => setSite({ ...site, [key]: v })}>
                    <Switch.Content>
                      <Switch.Control>
                        <Switch.Thumb />
                      </Switch.Control>
                      {label}
                    </Switch.Content>
                  </Switch>
                ))}
                <Description>{state.defaults.baseUrl}</Description>
                <div className="flex justify-between gap-2">
                  <Button variant="tertiary" onPress={() => setStep('admin')}>
                    {tc('back')}
                  </Button>
                  <Button type="submit" isPending={pending} data-testid="setup-finish">
                    {pending ? t('finishing') : t('finish')}
                  </Button>
                </div>
              </Form>
            ) : null}

            {step === 'done' ? (
              <div className="flex flex-col items-center gap-4 p-8 text-center" data-testid="setup-done">
                <motion.div initial={{ scale: 0.6, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={{ type: 'spring', stiffness: 260, damping: 18 }}>
                  <CircleCheckFill className="size-14 text-success" />
                </motion.div>
                <h2 className="text-xl font-semibold">{t('doneTitle')}</h2>
                <p className="text-sm text-muted">{t('doneBody', { app: site.appName, user: doneUser })}</p>
                <Button
                  onPress={() => {
                    router.push('/');
                    router.refresh();
                  }}
                >
                  {t('goToDashboard')}
                </Button>
              </div>
            ) : null}
          </motion.div>
        </AnimatePresence>
      </Card>
    </div>
  );
}
