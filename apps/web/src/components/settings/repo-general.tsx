'use client';

import { Button, Checkbox, Form, Input, Label, ListBox, Select, Switch, TextField, toast } from '@heroui/react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useState, type FormEvent } from 'react';
import { REPO_UNITS } from '@lightgit/shared/enums';
import { api, errorMessage } from '@/lib/api';
import type { RepoDetail, RepoUnit } from '@/lib/types';
import { Section } from './section';
import { Confirm } from '@/components/ui/confirm';

export function GeneralSettings({ repo, branches, orgs }: { repo: RepoDetail; branches: string[]; orgs: string[] }) {
  const t = useTranslations('repoSettings');
  const tc = useTranslations('common');
  const tr = useTranslations('repo');
  const router = useRouter();
  const base = `/repos/${repo.owner.username}/${repo.name}`;
  const [units, setUnits] = useState<Set<RepoUnit>>(new Set(repo.enabledUnits));
  const [merge, setMerge] = useState({ allowMerge: repo.allowMerge, allowSquash: repo.allowSquash, allowRebase: repo.allowRebase, deleteBranchOnMerge: repo.deleteBranchOnMerge });
  const [defaultBranch, setDefaultBranch] = useState(repo.defaultBranch);
  const [newOwner, setNewOwner] = useState('');
  const [pending, setPending] = useState<string | false>(false);

  const patch = async (key: string, body: Record<string, unknown>, after?: (r: { name: string; owner: { username: string } }) => void) => {
    setPending(key);
    try {
      const r = await api.patch<{ name: string; owner: { username: string } }>(base, body);
      toast.success(tc('saved'));
      if (after) after(r);
      else router.refresh();
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  const saveGeneral = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    const name = String(d.get('name'));
    void patch(
      'general',
      {
        name,
        description: String(d.get('description') ?? ''),
        website: String(d.get('website') ?? ''),
        topics: String(d.get('topics') ?? '')
          .split(/[,\s]+/)
          .map((x) => x.trim().toLowerCase())
          .filter(Boolean),
        isTemplate: d.get('isTemplate') === 'on',
        ...(defaultBranch !== repo.defaultBranch ? { defaultBranch } : {}),
      },
      (r) => {
        if (r.name !== repo.name) router.push(`/${r.owner.username}/${r.name}/settings`);
        router.refresh();
      },
    );
  };

  return (
    <div className="flex flex-col gap-6" data-testid="repo-settings">
      <Section title={t('general')}>
        <Form onSubmit={saveGeneral} className="flex flex-col gap-4">
          <TextField name="name" defaultValue={repo.name} isRequired>
            <Label>{tr('repoName')}</Label>
            <Input />
          </TextField>
          <TextField name="description" defaultValue={repo.description}>
            <Label>{tc('description')}</Label>
            <Input />
          </TextField>
          <TextField name="website" defaultValue={repo.website}>
            <Label>{tr('website')}</Label>
            <Input type="url" />
          </TextField>
          <TextField name="topics" defaultValue={repo.topics.join(', ')}>
            <Label>{tr('topics')}</Label>
            <Input placeholder={t('topicsPlaceholder')} />
          </TextField>
          {branches.length ? (
            <Select value={defaultBranch} onChange={(v) => setDefaultBranch(String(v))}>
              <Label>{t('defaultBranch')}</Label>
              <Select.Trigger>
                <Select.Value />
                <Select.Indicator />
              </Select.Trigger>
              <Select.Popover>
                <ListBox>
                  {branches.map((b) => (
                    <ListBox.Item key={b} id={b} textValue={b}>
                      {b}
                    </ListBox.Item>
                  ))}
                </ListBox>
              </Select.Popover>
            </Select>
          ) : null}
          <Checkbox name="isTemplate" defaultSelected={repo.isTemplate}>
            <Checkbox.Content>
              <Checkbox.Control>
                <Checkbox.Indicator />
              </Checkbox.Control>
              {tr('makeTemplate')}
            </Checkbox.Content>
          </Checkbox>
          <Button type="submit" className="self-start" isPending={pending === 'general'} data-testid="save-general">
            {tc('save')}
          </Button>
        </Form>
      </Section>

      <Section title={t('units')}>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {REPO_UNITS.filter((u) => u !== 'settings' && u !== 'code').map((u) => (
            <Switch
              key={u}
              isSelected={units.has(u)}
              onChange={(v) => {
                const next = new Set(units);
                if (v) next.add(u);
                else next.delete(u);
                setUnits(next);
              }}
            >
              <Switch.Content>
                <Switch.Control>
                  <Switch.Thumb />
                </Switch.Control>
                {tr(u === 'projects' ? 'projects' : u)}
              </Switch.Content>
            </Switch>
          ))}
        </div>
        <Button className="mt-4" size="sm" isPending={pending === 'units'} onPress={() => void patch('units', { enabledUnits: ['code', ...units].filter((x, i, a) => a.indexOf(x) === i) })}>
          {tc('save')}
        </Button>
      </Section>

      <Section title={t('mergeButton')}>
        <div className="flex flex-col gap-3">
          {(
            [
              ['allowMerge', t('allowMerge')],
              ['allowSquash', t('allowSquash')],
              ['allowRebase', t('allowRebase')],
              ['deleteBranchOnMerge', t('deleteBranchOnMerge')],
            ] as const
          ).map(([k, label]) => (
            <Checkbox key={k} isSelected={merge[k]} onChange={(v) => setMerge({ ...merge, [k]: v })}>
              <Checkbox.Content>
                <Checkbox.Control>
                  <Checkbox.Indicator />
                </Checkbox.Control>
                {label}
              </Checkbox.Content>
            </Checkbox>
          ))}
          <Button size="sm" className="self-start" isPending={pending === 'merge'} onPress={() => void patch('merge', merge)}>
            {tc('save')}
          </Button>
        </div>
      </Section>

      <Section title={tc('dangerZone')} danger>
        <div className="flex flex-col divide-y divide-separator">
          <div className="flex flex-wrap items-center gap-3 pb-4">
            <div className="flex-1">
              <div className="font-medium">{t('changeVisibility')}</div>
              <div className="text-sm text-muted">{repo.isPrivate ? t('visibilityPrivateHelp') : t('visibilityPublicHelp')}</div>
            </div>
            <Confirm
              danger={!repo.isPrivate}
              trigger={<Button variant="danger-soft" size="sm" data-testid="toggle-visibility">{repo.isPrivate ? t('makePublic') : t('makePrivate')}</Button>}
              title={repo.isPrivate ? t('makePublic') : t('makePrivate')}
              confirmLabel={tc('confirm')}
              onConfirm={() => patch('visibility', { isPrivate: !repo.isPrivate })}
            />
          </div>
          <div className="flex flex-wrap items-center gap-3 py-4">
            <div className="flex-1">
              <div className="font-medium">{repo.isArchived ? t('unarchive') : t('archive')}</div>
              <div className="text-sm text-muted">{t('archiveHelp')}</div>
            </div>
            <Confirm
              trigger={<Button variant="danger-soft" size="sm" data-testid="toggle-archive">{repo.isArchived ? t('unarchive') : t('archive')}</Button>}
              title={repo.isArchived ? t('unarchive') : t('archive')}
              confirmLabel={tc('confirm')}
              onConfirm={async () => {
                try {
                  await api.post(`${base}/${repo.isArchived ? 'unarchive' : 'archive'}`);
                  router.refresh();
                } catch (err) {
                  toast.danger(errorMessage(err));
                }
              }}
            />
          </div>
          <div className="flex flex-wrap items-center gap-3 py-4">
            <div className="flex-1">
              <div className="font-medium">{t('transfer')}</div>
              <div className="text-sm text-muted">{t('transferHelp')}</div>
            </div>
            <input value={newOwner} onChange={(e) => setNewOwner(e.target.value)} list="transfer-orgs" placeholder={t('newOwner')} aria-label={t('newOwner')} className="h-8 w-44 rounded-lg border border-separator bg-surface px-2 text-sm" />
            <datalist id="transfer-orgs">
              {orgs.map((o) => (
                <option key={o} value={o} />
              ))}
            </datalist>
            <Confirm
              trigger={<Button variant="danger-soft" size="sm" isDisabled={!newOwner}>{t('transfer')}</Button>}
              title={`${t('transfer')} → ${newOwner}`}
              confirmLabel={t('transfer')}
              typeToConfirm={repo.fullName}
              onConfirm={async () => {
                try {
                  const r = await api.post<{ owner: { username: string }; name: string }>(`${base}/transfer`, { newOwner });
                  router.push(`/${r.owner.username}/${r.name}`);
                } catch (err) {
                  toast.danger(errorMessage(err));
                }
              }}
            />
          </div>
          <div className="flex flex-wrap items-center gap-3 pt-4">
            <div className="flex-1">
              <div className="font-medium">{t('deleteRepo')}</div>
              <div className="text-sm text-muted">{t('deleteRepoHelp')}</div>
            </div>
            <Confirm
              trigger={<Button variant="danger" size="sm" data-testid="delete-repo">{t('deleteRepo')}</Button>}
              title={t('deleteRepo')}
              body={t('deleteRepoHelp')}
              confirmLabel={t('deleteRepo')}
              typeToConfirm={repo.fullName}
              onConfirm={async () => {
                try {
                  await api.del(base);
                  router.push(`/${repo.owner.username}`);
                  router.refresh();
                } catch (err) {
                  toast.danger(errorMessage(err));
                }
              }}
            />
          </div>
        </div>
      </Section>
    </div>
  );
}
