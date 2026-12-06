'use client';

import { Alert, Button, ButtonGroup, Checkbox, Dropdown, Input, Label, TextArea, TextField, toast } from '@heroui/react';
import { ChevronDown, CircleCheckFill, CircleXmarkFill, CodeMerge, TriangleExclamation, ArrowsRotateRight, TrashBin, Clock } from '@gravity-ui/icons';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import useSWR from 'swr';
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import type { MergeCheck, MergeStyle, PullRequest } from '@/lib/types';
import { StatusIcon } from '@/components/repo/status-icon';
import { RelativeTime } from '@/components/ui/time';
import { FadeIn } from '@/components/ui/motion';
import { rich } from '@/lib/rich';

const STYLE_KEYS: Record<MergeStyle, { label: 'mergeCommit' | 'squash' | 'rebase'; help: 'mergeCommitHelp' | 'squashHelp' | 'rebaseHelp' }> = {
  merge: { label: 'mergeCommit', help: 'mergeCommitHelp' },
  squash: { label: 'squash', help: 'squashHelp' },
  rebase: { label: 'rebase', help: 'rebaseHelp' },
};

export function MergeBox({ owner, repo, pull, canMerge, deleteBranchDefault }: { owner: string; repo: string; pull: PullRequest; canMerge: boolean; deleteBranchDefault: boolean }) {
  const t = useTranslations('pulls');
  const tc = useTranslations('common');
  const router = useRouter();
  const base = `/repos/${owner}/${repo}/pulls/${pull.number}`;
  const { data: check, mutate, isLoading } = useSWR<MergeCheck>(pull.state === 'open' ? `${base}/merge` : null, { refreshInterval: (d) => (d && d.statusChecks.some((s) => s.state === 'pending') ? 5000 : 0) });
  const [style, setStyle] = useState<MergeStyle | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [title, setTitle] = useState('');
  const [message, setMessage] = useState('');
  const [deleteBranch, setDeleteBranch] = useState(deleteBranchDefault);
  const [pending, setPending] = useState<string | false>(false);

  const run = async (key: string, fn: () => Promise<unknown>) => {
    setPending(key);
    try {
      await fn();
      await mutate();
      router.refresh();
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  if (pull.merged) {
    return (
      <FadeIn>
        <div className="flex items-center gap-3 rounded-2xl border border-[oklch(0.6_0.2_300)]/40 bg-[oklch(0.6_0.2_300)]/10 px-4 py-3 text-sm" data-testid="merged-box">
          <CodeMerge className="size-5 text-[oklch(0.6_0.2_300)]" />
          <span>
            {rich(t, 'mergedBy', {
              user: <b>{pull.mergedBy?.username ?? ''}</b>,
              sha: <code className="font-mono">{pull.mergeCommitSha?.slice(0, 7)}</code>,
              base: <code className="font-mono">{pull.base.ref}</code>,
              time: <RelativeTime date={pull.mergedAt} />,
            })}
          </span>
          {canMerge && pull.head.repo === pull.base.repo ? (
            <Button size="sm" variant="secondary" className="ml-auto" isPending={pending === 'delete'} onPress={() => void run('delete', () => api.del(`${base}/branch`).then(() => toast.success(t('branchDeleted'))))}>
              <TrashBin className="size-4" />
              {t('deleteBranch')}
            </Button>
          ) : null}
        </div>
      </FadeIn>
    );
  }

  if (pull.state === 'closed') {
    return (
      <div className="flex items-center gap-3 rounded-2xl border border-separator bg-surface px-4 py-3 text-sm">
        <CircleXmarkFill className="size-5 text-danger" />
        {t('closedPull')}
      </div>
    );
  }

  const allowed = check?.allowedStyles ?? [];
  const current: MergeStyle = style && allowed.includes(style) ? style : (allowed[0] ?? 'merge');
  const stateIcon = !check || isLoading ? <Clock className="size-5 text-muted" /> : check.mergeable ? <CircleCheckFill className="size-5 text-success" /> : check.state === 'conflicting' ? <TriangleExclamation className="size-5 text-warning" /> : <CircleXmarkFill className="size-5 text-danger" />;
  const stateText = !check ? t('checking') : check.state === 'mergeable' && check.mergeable ? t('mergeable') : check.state === 'conflicting' ? t('conflicting') : check.state === 'behind' ? t('behind') : t('blocked');

  return (
    <FadeIn>
      <div className="overflow-hidden rounded-2xl border border-separator bg-surface" data-testid="merge-box" data-state={check?.state ?? 'unknown'}>
        {check && (check.statusChecks.length > 0 || check.requiredApprovals > 0) ? (
          <div className="flex flex-col gap-2 border-b border-separator px-4 py-3 text-sm">
            {check.requiredApprovals > 0 ? (
              <div className="flex items-center gap-2">
                {check.approvals >= check.requiredApprovals ? <CircleCheckFill className="size-4 text-success" /> : <Clock className="size-4 text-warning" />}
                {t('approvalsCount', { count: check.approvals, required: check.requiredApprovals })}
              </div>
            ) : null}
            {check.statusChecks.map((s) => (
              <div key={s.context} className="flex items-center gap-2" data-testid="status-check">
                <StatusIcon status={s.state === 'missing' ? 'queued' : s.state} />
                <span className="font-medium">{s.context}</span>
                <span className="text-xs text-muted">{s.state}</span>
              </div>
            ))}
          </div>
        ) : null}
        <div className="flex items-start gap-3 px-4 py-3">
          {stateIcon}
          <div className="flex-1">
            <div className="font-semibold" data-testid="merge-state">
              {stateText}
            </div>
            {check?.reasons.length ? (
              <ul className="mt-1 list-disc pl-5 text-sm text-muted" data-testid="merge-reasons">
                {check.reasons.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            ) : null}
            {check?.conflicts.length ? (
              <div className="mt-2 text-sm">
                <div className="text-muted">{t('conflictFiles')}</div>
                <ul className="font-mono text-xs">
                  {check.conflicts.map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
          {canMerge && check && (check.state === 'behind' || check.reasons.some((r) => /up to date|behind/i.test(r))) ? (
            <Dropdown>
              <Button size="sm" variant="secondary" isPending={pending === 'update'}>
                <ArrowsRotateRight className="size-4" />
                {t('updateBranch')}
                <ChevronDown className="size-3.5" />
              </Button>
              <Dropdown.Popover placement="bottom end">
                <Dropdown.Menu aria-label={t('updateBranch')} onAction={(k) => void run('update', () => api.post(`${base}/update`, { style: String(k) }))}>
                  <Dropdown.Item id="merge" textValue={t('updateBranch')}>
                    <Label>{t('updateBranch')}</Label>
                  </Dropdown.Item>
                  <Dropdown.Item id="rebase" textValue={t('updateBranchRebase')}>
                    <Label>{t('updateBranchRebase')}</Label>
                  </Dropdown.Item>
                </Dropdown.Menu>
              </Dropdown.Popover>
            </Dropdown>
          ) : null}
        </div>
        {pull.isDraft ? (
          <div className="flex items-center justify-between gap-3 border-t border-separator px-4 py-3 text-sm">
            <span className="text-muted">{t('draftNotice')}</span>
            {canMerge || pull.viewer?.canEdit ? (
              <Button size="sm" isPending={pending === 'ready'} onPress={() => void run('ready', () => api.patch(base, { isDraft: false }))} data-testid="ready-for-review">
                {t('readyForReview')}
              </Button>
            ) : null}
          </div>
        ) : canMerge && allowed.length ? (
          <div className="border-t border-separator px-4 py-3">
            {confirming ? (
              <div className="flex flex-col gap-3" data-testid="merge-confirm">
                {current !== 'rebase' ? (
                  <>
                    <TextField value={title} onChange={setTitle}>
                      <Label>{t('mergeTitle')}</Label>
                      <Input placeholder={current === 'squash' ? `${pull.title} (#${pull.number})` : `Merge pull request #${pull.number}`} />
                    </TextField>
                    <TextField value={message} onChange={setMessage} aria-label={t('mergeMessage')}>
                      <TextArea rows={3} />
                    </TextField>
                  </>
                ) : null}
                {pull.head.repo === pull.base.repo ? (
                  <Checkbox isSelected={deleteBranch} onChange={setDeleteBranch}>
                    <Checkbox.Content>
                      <Checkbox.Control>
                        <Checkbox.Indicator />
                      </Checkbox.Control>
                      {t('deleteBranchAfter')}
                    </Checkbox.Content>
                  </Checkbox>
                ) : null}
                <div className="flex gap-2">
                  <Button
                    isPending={pending === 'merge'}
                    data-testid="confirm-merge"
                    onPress={() =>
                      void run('merge', async () => {
                        await api.post(`${base}/merge`, { style: current, title: title || undefined, message: message || undefined, deleteBranch, headSha: pull.head.sha });
                        setConfirming(false);
                      })
                    }
                  >
                    {t('confirmMerge')}
                  </Button>
                  <Button variant="tertiary" onPress={() => setConfirming(false)}>
                    {tc('cancel')}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-3">
                <ButtonGroup>
                  <Button isDisabled={!check?.mergeable} onPress={() => setConfirming(true)} data-testid="merge-button" className="bg-success text-white">
                    <CodeMerge className="size-4" />
                    {t(STYLE_KEYS[current].label)}
                  </Button>
                  {allowed.length > 1 ? (
                    <Dropdown>
                      <Button isIconOnly isDisabled={!check?.mergeable} aria-label={t('mergeTitle')} className="bg-success text-white" data-testid="merge-style">
                        <ChevronDown className="size-4" />
                      </Button>
                      <Dropdown.Popover placement="bottom start" className="w-80">
                        <Dropdown.Menu aria-label={t('mergeTitle')} selectionMode="single" selectedKeys={[current]} onAction={(k) => setStyle(k as MergeStyle)}>
                          {allowed.map((s) => (
                            <Dropdown.Item key={s} id={s} textValue={t(STYLE_KEYS[s].label)} data-testid={`merge-style-${s}`}>
                              <div className="flex flex-col">
                                <Label>{t(STYLE_KEYS[s].label)}</Label>
                                <span className="text-xs text-muted">{t(STYLE_KEYS[s].help)}</span>
                              </div>
                              <Dropdown.ItemIndicator />
                            </Dropdown.Item>
                          ))}
                        </Dropdown.Menu>
                      </Dropdown.Popover>
                    </Dropdown>
                  ) : null}
                </ButtonGroup>
                <span className="text-xs text-muted">{t(STYLE_KEYS[current].help)}</span>
              </div>
            )}
          </div>
        ) : null}
        {check && !check.mergeable && check.state === 'conflicting' ? (
          <Alert status="warning" className="rounded-none border-t border-separator">
            <Alert.Indicator />
            <Alert.Content>
              <Alert.Description className="font-mono text-xs">
                git fetch origin && git checkout {pull.head.ref} && git merge origin/{pull.base.ref}
              </Alert.Description>
            </Alert.Content>
          </Alert>
        ) : null}
      </div>
    </FadeIn>
  );
}
