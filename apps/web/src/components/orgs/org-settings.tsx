'use client';

import { Button, Form, Input, Label, ListBox, Select, Switch, TextArea, TextField, toast } from '@heroui/react';
import { Plus, TrashBin, Persons } from '@gravity-ui/icons';
import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '@/lib/api';
import type { OrgMember, Profile, Team } from '@/lib/types';
import { Section } from '@/components/settings/section';
import { AvatarManager } from '@/components/settings/avatar-manager';
import { Confirm } from '@/components/ui/confirm';
import { UserAvatar } from '@/components/ui/user-avatar';
import { Empty } from '@/components/ui/empty';

const PERMS = ['read', 'write', 'admin'] as const;
const ROLES = ['member', 'admin', 'owner'] as const;

export function OrgSettings({ org, profile, members, teams, isOwner }: { org: string; profile: Profile; members: OrgMember[]; teams: Team[]; isOwner: boolean }) {
  const t = useTranslations('orgs');
  const tc = useTranslations('common');
  const router = useRouter();
  const base = `/orgs/${encodeURIComponent(org)}`;
  const [pending, setPending] = useState<string | false>(false);
  const [visible, setVisible] = useState(profile.orgMembersVisible ?? true);
  const [defaultPerm, setDefaultPerm] = useState(profile.orgDefaultRepoPerm ?? 'read');
  const [runs, setRuns] = useState(members);

  const call = async (key: string, fn: () => Promise<unknown>, after?: () => void) => {
    setPending(key);
    try {
      await fn();
      toast.success(tc('saved'));
      if (after) after();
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
    void call('general', () =>
      api.patch(base, {
        fullName: String(d.get('fullName') ?? ''),
        bio: String(d.get('bio') ?? ''),
        website: String(d.get('website') ?? ''),
        location: String(d.get('location') ?? ''),
        orgMembersVisible: visible,
        orgDefaultRepoPerm: defaultPerm,
      }),
    );
  };

  return (
    <div className="flex flex-col gap-6">
      {isOwner ? (
        <AvatarManager target={profile} uploadUrl={`${base}/avatar`} deleteUrl={`${base}/avatar`} title={t('avatar')} />
      ) : null}
      <Section title={t('general')}>
        <Form onSubmit={saveGeneral} className="flex flex-col gap-4">
          <TextField name="fullName" defaultValue={profile.fullName}>
            <Label>{t('displayName')}</Label>
            <Input />
          </TextField>
          <TextField name="bio" defaultValue={profile.bio}>
            <Label>{tc('description')}</Label>
            <TextArea rows={3} />
          </TextField>
          <TextField name="website" defaultValue={profile.website}>
            <Label>{tc('website')}</Label>
            <Input type="url" />
          </TextField>
          <TextField name="location" defaultValue={profile.location}>
            <Label>{t('location')}</Label>
            <Input />
          </TextField>
          <div className="flex flex-col gap-1 text-sm">
            <Label>{t('defaultRepoPermission')}</Label>
            <Select value={defaultPerm} onChange={(v) => setDefaultPerm(String(v))} className="w-44">
              <Select.Trigger>
                <Select.Value />
                <Select.Indicator />
              </Select.Trigger>
              <Select.Popover>
                <ListBox>
                  {PERMS.map((p) => (
                    <ListBox.Item key={p} id={p} textValue={p}>
                      {p}
                    </ListBox.Item>
                  ))}
                </ListBox>
              </Select.Popover>
            </Select>
          </div>
          <Switch isSelected={visible} onChange={setVisible}>
            <Switch.Content>
              <Switch.Control>
                <Switch.Thumb />
              </Switch.Control>
              {t('membersVisible')}
            </Switch.Content>
          </Switch>
          <Button type="submit" className="self-start" isPending={pending === 'general'} data-testid="save-org">
            {tc('save')}
          </Button>
        </Form>
      </Section>

      <Section title={t('members')} description={t('people')}>
        {runs.length ? (
          <ul className="divide-y divide-separator rounded-xl border border-separator" data-testid="org-member-rows">
            {runs.map((m) => (
              <li key={m.id} className="flex items-center gap-3 px-3 py-2">
                <UserAvatar user={m} px={28} />
                <span className="min-w-0 flex-1 truncate font-semibold">{m.username}</span>
                <Select
                  aria-label={t('role')}
                  value={m.role}
                  className="w-32"
                  isDisabled={!isOwner || m.role === 'owner'}
                  onChange={(v) =>
                    void call(`role-${m.username}`, () => api.put(`${base}/members/${m.username}/role`, { role: String(v) }), () => setRuns(runs.map((x) => (x.id === m.id ? { ...x, role: String(v) } : x))))
                  }
                >
                  <Select.Trigger>
                    <Select.Value />
                    <Select.Indicator />
                  </Select.Trigger>
                  <Select.Popover>
                    <ListBox>
                      {ROLES.map((r) => (
                        <ListBox.Item key={r} id={r} textValue={t(`role${r.charAt(0).toUpperCase()}${r.slice(1)}` as 'roleOwner')}>
                          {t(`role${r.charAt(0).toUpperCase()}${r.slice(1)}` as 'roleOwner')}
                        </ListBox.Item>
                      ))}
                    </ListBox>
                  </Select.Popover>
                </Select>
                <Confirm
                  trigger={
                    <Button isIconOnly size="sm" variant="ghost" aria-label={t('removeMember')} isDisabled={m.role === 'owner' && !isOwner} data-testid="remove-org-member">
                      <TrashBin className="size-4 text-danger" />
                    </Button>
                  }
                  title={`${t('removeMember')} ${m.username}?`}
                  confirmLabel={t('removeMember')}
                  onConfirm={() => call(`remove-${m.username}`, () => api.del(`${base}/members/${m.username}`), () => setRuns(runs.filter((x) => x.id !== m.id)))}
                />
              </li>
            ))}
          </ul>
        ) : (
          <Empty icon={<Persons />} title={t('noMembers')} className="py-8" />
        )}
        <AddMember onAdd={(name) => call('add', () => api.put(`${base}/members/${name}`, { role: 'member' }).then(() => router.refresh()))} />
      </Section>

      <Section title={t('teams')} description={t('teamsHelp')}>
        {teams.length ? (
          <ul className="divide-y divide-separator rounded-xl border border-separator" data-testid="org-team-rows">
            {teams.map((team) => (
              <li key={team.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                <span className="font-semibold">{team.name}</span>
                <span className="rounded-full bg-default px-2 py-0.5 text-xs">{team.permission}</span>
                <span className="flex-1 truncate text-xs text-muted">
                  {team.numMembers} · {team.description}
                </span>
                <Confirm
                  trigger={
                    <Button isIconOnly size="sm" variant="ghost" aria-label={tc('delete')}>
                      <TrashBin className="size-4 text-danger" />
                    </Button>
                  }
                  title={`${tc('delete')} ${team.name}?`}
                  confirmLabel={tc('delete')}
                  onConfirm={() => call(`team-${team.id}`, () => api.del(`${base}/teams/${team.id}`))}
                />
              </li>
            ))}
          </ul>
        ) : (
          <Empty title={t('noTeams')} className="py-8" />
        )}
        <NewTeam onCreate={(body) => call('new-team', () => api.post(`${base}/teams`, body))} />
      </Section>

      {isOwner ? (
        <Section title={tc('dangerZone')} danger>
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex-1">
              <div className="font-medium">{t('deleteOrg')}</div>
              <div className="text-sm text-muted">{t('deleteOrgHelp')}</div>
            </div>
            <Confirm
              trigger={<Button variant="danger" size="sm" data-testid="delete-org">{t('deleteOrg')}</Button>}
              title={`${t('deleteOrg')} ${org}?`}
              confirmLabel={t('deleteOrg')}
              typeToConfirm={org}
              onConfirm={async () => {
                await api.del(base);
                router.push('/');
                router.refresh();
              }}
            />
          </div>
        </Section>
      ) : null}
    </div>
  );
}

function AddMember({ onAdd }: { onAdd: (username: string) => void }) {
  const t = useTranslations('orgs');
  const [name, setName] = useState('');
  return (
    <div className="mt-4 flex flex-wrap items-end gap-2">
      <label className="flex flex-col gap-1 text-sm">
        <span className="font-medium">{t('addMember')}</span>
        <input value={name} onChange={(e) => setName(e.target.value)} className="h-9 w-56 rounded-xl border border-separator bg-surface px-3 text-sm outline-none focus:border-accent" data-testid="org-member-input" />
      </label>
      <Button
        isDisabled={!name}
        data-testid="add-org-member"
        onPress={() => {
          onAdd(name);
          setName('');
        }}
      >
        <Plus className="size-4" />
        {t('addMember')}
      </Button>
    </div>
  );
}

function NewTeam({ onCreate }: { onCreate: (body: { name: string; description: string; permission: string; includesAllRepos: boolean }) => void }) {
  const t = useTranslations('orgs');
  const [name, setName] = useState('');
  const [perm, setPerm] = useState<string>('read');
  const [all, setAll] = useState(false);
  return (
    <Form
      className="mt-4 grid grid-cols-1 items-end gap-3 sm:grid-cols-[16rem_10rem_auto_auto]"
      onSubmit={(e: FormEvent<HTMLFormElement>) => {
        e.preventDefault();
        if (!name) return;
        onCreate({ name, description: '', permission: perm, includesAllRepos: all });
        setName('');
      }}
    >
      <TextField name="teamName" value={name} onChange={setName} isRequired>
        <Label>{t('teamName')}</Label>
        <Input className="font-mono" data-testid="team-name" />
      </TextField>
      <div className="flex flex-col gap-1 text-sm">
        <Label>{t('permission')}</Label>
        <Select aria-label={t('permission')} value={perm} onChange={(v) => setPerm(String(v))}>
          <Select.Trigger>
            <Select.Value />
            <Select.Indicator />
          </Select.Trigger>
          <Select.Popover>
            <ListBox>
              {PERMS.map((p) => (
                <ListBox.Item key={p} id={p} textValue={t(`perm${p.charAt(0).toUpperCase()}${p.slice(1)}` as 'permRead')}>
                  {t(`perm${p.charAt(0).toUpperCase()}${p.slice(1)}` as 'permRead')}
                </ListBox.Item>
              ))}
            </ListBox>
          </Select.Popover>
        </Select>
      </div>
      <label className="flex h-9 items-center gap-2 text-sm">
        <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
        {t('includesAllRepos')}
      </label>
      <Button type="submit" isDisabled={!name} data-testid="create-team">
        {t('newTeam')}
      </Button>
    </Form>
  );
}
