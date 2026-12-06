'use client';

import { Button, Chip, toast } from '@heroui/react';
import { ArrowDownToLine, ArrowsRotateRight, ChevronDown, ChevronRight, CircleStop, Server, CodeCommit, BranchesDown } from '@gravity-ui/icons';
import NextLink from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import useSWR from 'swr';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import type { ActionJob, ActionRun } from '@/lib/types';
import { StatusIcon } from '@/components/repo/status-icon';
import { RelativeTime, formatDuration } from '@/components/ui/time';
import { formatBytes } from '@/lib/format';

const TERMINAL = new Set(['success', 'failure', 'cancelled', 'skipped', 'timed_out']);

// Strip ANSI escape sequences (colors / cursor movement) from runner output
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

interface LogLine {
  n: number;
  text: string;
  kind: 'group' | 'endgroup' | 'error' | 'warning' | 'line';
}

function parseLog(text: string): LogLine[] {
  return text
    .replace(ANSI, '')
    .split('\n')
    .map((raw, i) => {
      if (raw.startsWith('##[group]')) return { n: i + 1, text: raw.slice(9), kind: 'group' as const };
      if (raw.startsWith('##[endgroup]')) return { n: i + 1, text: '', kind: 'endgroup' as const };
      if (raw.startsWith('##[error]')) return { n: i + 1, text: raw.slice(9), kind: 'error' as const };
      if (raw.startsWith('##[warning]')) return { n: i + 1, text: raw.slice(11), kind: 'warning' as const };
      return { n: i + 1, text: raw, kind: 'line' as const };
    });
}

/** Live job log: SSE while the job runs, plain fetch once finished */
function JobLog({ owner, repo, run, job, onStatus }: { owner: string; repo: string; run: number; job: ActionJob; onStatus: () => void }) {
  const t = useTranslations('actions');
  const [text, setText] = useState('');
  const [live, setLive] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<number>>(new Set());
  const bottom = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const url = `/api/v1/repos/${owner}/${repo}/actions/runs/${run}/jobs/${job.id}/logs`;

  useEffect(() => {
    setText('');
    let es: EventSource | null = null;
    let cancelled = false;
    if (TERMINAL.has(job.status)) {
      void fetch(url, { credentials: 'same-origin' })
        .then((r) => (r.ok ? r.text() : ''))
        .then((body) => {
          if (!cancelled) setText(body);
        });
    } else {
      es = new EventSource(`${url}?follow=1`);
      setLive(true);
      es.addEventListener('log', (e) => {
        const { text: chunk } = JSON.parse((e as MessageEvent<string>).data) as { text: string };
        setText((prev) => prev + chunk);
      });
      es.addEventListener('status', () => onStatus());
      es.addEventListener('end', () => {
        setLive(false);
        es?.close();
        onStatus();
      });
      es.onerror = () => {
        setLive(false);
        es?.close();
      };
    }
    return () => {
      cancelled = true;
      es?.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job.id, job.status === 'queued' || job.status === 'blocked' ? 'waiting' : TERMINAL.has(job.status) ? 'done' : 'running']);

  useEffect(() => {
    if (follow.current) bottom.current?.scrollIntoView({ block: 'end' });
  }, [text]);

  const lines = useMemo(() => parseLog(text), [text]);
  // Group membership: collapsed groups hide their lines
  let hiddenUntilEnd = false;
  let groupStart = -1;

  return (
    <div className="overflow-hidden rounded-2xl border border-separator bg-[oklch(0.18_0.005_286)] text-[oklch(0.92_0_0)]" data-testid="job-log">
      <div className="flex items-center gap-2 border-b border-white/10 px-4 py-2 text-xs">
        <span className="font-semibold">{t('logs')}</span>
        {live ? (
          <Chip size="sm" color="success" variant="soft" data-testid="log-live">
            <span className="mr-1 inline-block size-1.5 animate-pulse rounded-full bg-success" />
            {t('followLogs')}
          </Chip>
        ) : null}
        <a href={url} className="ml-auto inline-flex items-center gap-1 opacity-70 hover:opacity-100" download={`${job.key}.log`}>
          <ArrowDownToLine className="size-3.5" />
          raw
        </a>
      </div>
      <div
        className="log-view max-h-[65vh] overflow-auto py-2"
        onScroll={(e) => {
          const el = e.currentTarget;
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {job.status === 'queued' || job.status === 'blocked' ? <p className="px-4 py-2 text-xs opacity-70">{t('waitingForRunner')}</p> : null}
        {lines.map((l) => {
          if (l.kind === 'endgroup') {
            hiddenUntilEnd = false;
            return null;
          }
          if (l.kind === 'group') {
            groupStart = l.n;
            const isCollapsed = collapsed.has(l.n);
            hiddenUntilEnd = isCollapsed;
            return (
              <button
                key={l.n}
                type="button"
                className="log-line log-group flex w-full items-center gap-1 px-4 text-left"
                onClick={() =>
                  setCollapsed((s) => {
                    const next = new Set(s);
                    if (next.has(l.n)) next.delete(l.n);
                    else next.add(l.n);
                    return next;
                  })
                }
              >
                <span className="w-10 shrink-0 select-none text-right opacity-40">{l.n}</span>
                {isCollapsed ? <ChevronRight className="size-3.5" /> : <ChevronDown className="size-3.5" />}
                {l.text}
              </button>
            );
          }
          if (hiddenUntilEnd && groupStart > 0) return null;
          return (
            <div key={l.n} className={`log-line flex gap-3 px-4 ${l.kind === 'error' ? 'log-error' : l.kind === 'warning' ? 'text-warning' : ''}`}>
              <span className="w-10 shrink-0 select-none text-right opacity-40">{l.n}</span>
              <span className="whitespace-pre-wrap break-all">{l.text || ' '}</span>
            </div>
          );
        })}
        <div ref={bottom} />
      </div>
    </div>
  );
}

export function RunView({ owner, repo, initial, canControl, initialJob }: { owner: string; repo: string; initial: ActionRun; canControl: boolean; initialJob: string | null }) {
  const t = useTranslations('actions');
  const router = useRouter();
  const base = `/repos/${owner}/${repo}/actions/runs/${initial.number}`;
  const { data: run, mutate } = useSWR<ActionRun>(base, { fallbackData: initial, refreshInterval: (d) => (d && TERMINAL.has(d.status) ? 0 : 3000) });
  const r = run ?? initial;
  const jobs = r.jobs ?? [];
  const [selected, setSelected] = useState<string | null>(initialJob ?? jobs.find((j) => !TERMINAL.has(j.status))?.id ?? jobs[0]?.id ?? null);
  const job = jobs.find((j) => j.id === selected) ?? jobs[0] ?? null;
  const statusLabel = (s: string) => (t.has(`statusLabels.${s}` as never) ? t(`statusLabels.${s}` as never) : s);

  const control = async (action: 'cancel' | 'rerun' | 'rerun-failed') => {
    try {
      if (action === 'cancel') await api.post(`${base}/cancel`);
      else await api.post(`${base}/rerun`, { failedOnly: action === 'rerun-failed' });
      await mutate();
      router.refresh();
    } catch (err) {
      toast.danger(errorMessage(err));
    }
  };

  return (
    <div className="flex flex-col gap-6" data-testid="run-view" data-status={r.status}>
      <header className="flex flex-wrap items-start gap-3">
        <StatusIcon status={r.status} className="mt-1.5 size-6" />
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl font-semibold">
            {r.name} <span className="font-normal text-muted">#{r.number}</span>
          </h1>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted">
            <Chip size="sm" variant="soft" data-testid="run-status">
              {statusLabel(r.status)}
            </Chip>
            <span>{t('triggeredBy', { event: r.event, actor: r.actor?.username ?? 'lightgit' })}</span>
            <span className="flex items-center gap-1">
              <BranchesDown className="size-3.5" />
              {r.headBranch}
            </span>
            <NextLink href={`/${owner}/${repo}/commit/${r.headSha}`} className="flex items-center gap-1 font-mono hover:text-accent">
              <CodeCommit className="size-3.5" />
              {r.headSha.slice(0, 7)}
            </NextLink>
            <RelativeTime date={r.createdAt} />
            {r.durationMs ? <span>{formatDuration(r.durationMs)}</span> : null}
          </div>
        </div>
        {canControl ? (
          <div className="flex gap-2">
            {!TERMINAL.has(r.status) ? (
              <Button size="sm" variant="danger-soft" onPress={() => void control('cancel')} data-testid="cancel-run">
                <CircleStop className="size-4" />
                {t('cancel')}
              </Button>
            ) : (
              <>
                {jobs.some((j) => ['failure', 'cancelled', 'timed_out'].includes(j.status)) ? (
                  <Button size="sm" variant="secondary" onPress={() => void control('rerun-failed')}>
                    {t('rerunFailed')}
                  </Button>
                ) : null}
                <Button size="sm" variant="secondary" onPress={() => void control('rerun')} data-testid="rerun">
                  <ArrowsRotateRight className="size-4" />
                  {t('rerun')}
                </Button>
              </>
            )}
          </div>
        ) : null}
      </header>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[17rem_minmax(0,1fr)]">
        <aside className="flex flex-col gap-4">
          <nav className="flex flex-col gap-0.5 text-sm" aria-label={t('jobs')}>
            <h2 className="mb-1 text-xs font-semibold text-muted">{t('jobs')}</h2>
            {jobs.map((j) => (
              <button key={j.id} type="button" onClick={() => setSelected(j.id)} className={`flex items-center gap-2 rounded-lg px-3 py-2 text-left hover:bg-default ${job?.id === j.id ? 'bg-default font-semibold' : ''}`} data-testid="job-item" data-status={j.status}>
                <StatusIcon status={j.status} />
                <span className="min-w-0 flex-1 truncate">{j.name}</span>
                {j.startedAt && j.finishedAt ? <span className="text-xs text-muted">{formatDuration(new Date(j.finishedAt).getTime() - new Date(j.startedAt).getTime())}</span> : null}
              </button>
            ))}
          </nav>
          {r.artifacts?.length ? (
            <section className="text-sm">
              <h2 className="mb-1 text-xs font-semibold text-muted">{t('artifacts')}</h2>
              <ul className="flex flex-col gap-1">
                {r.artifacts.map((a) => (
                  <li key={a.id}>
                    <a href={`/api/v1${base}/artifacts/${a.id}`} className="flex items-center gap-2 rounded-lg px-3 py-1.5 hover:bg-default" data-testid="artifact-link">
                      <ArrowDownToLine className="size-4 text-muted" />
                      <span className="flex-1 truncate">{a.name}</span>
                      <span className="text-xs text-muted">{formatBytes(a.size)}</span>
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </aside>
        {job ? (
          <div className="flex min-w-0 flex-col gap-4">
            <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-separator bg-surface px-4 py-3 text-sm">
              <StatusIcon status={job.status} />
              <span className="font-semibold">{job.name}</span>
              <Chip size="sm" variant="soft">
                {statusLabel(job.status)}
              </Chip>
              {job.runner ? (
                <span className="flex items-center gap-1 text-xs text-muted">
                  <Server className="size-3.5" />
                  {job.runner.name}
                </span>
              ) : null}
              <span className="text-xs text-muted">{job.runsOn.join(', ')}</span>
              {job.attempt > 1 ? <span className="text-xs text-muted">{t('attempt', { n: job.attempt })}</span> : null}
            </div>
            {job.steps.length ? (
              <ol className="flex flex-col divide-y divide-separator overflow-hidden rounded-2xl border border-separator bg-surface text-sm" data-testid="job-steps">
                {job.steps.map((s) => (
                  <li key={s.number} className="flex items-center gap-3 px-4 py-2" data-testid="job-step" data-status={s.status}>
                    <StatusIcon status={s.status} />
                    <span className="flex-1 truncate">{s.name}</span>
                    {s.startedAt && s.finishedAt ? <span className="text-xs text-muted">{formatDuration(new Date(s.finishedAt).getTime() - new Date(s.startedAt).getTime())}</span> : null}
                  </li>
                ))}
              </ol>
            ) : null}
            <JobLog owner={owner} repo={repo} run={r.number} job={job} onStatus={() => void mutate()} />
          </div>
        ) : null}
      </div>
    </div>
  );
}
