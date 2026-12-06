'use client';

import { Button, Checkbox, Form, Input, Label, ListBox, Select, Switch, TextArea, TextField, toast } from '@heroui/react';
import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '@/lib/api';

interface Templates {
  gitignore: string[];
  licenses: Array<{ id: string; name: string }>;
}

/**
 * Create a repository for the signed-in user or one of their organizations.
 * "Load from template" is handled by the caller through `template` (a fork of
 * the template with fresh history).
 */
export function NewRepoForm({ orgs, templates }: { orgs: string[]; templates: Templates }) {
  const t = useTranslations('repo');
  const tc = useTranslations('common');
  const router = useRouter();
  const [owner, setOwner] = useState('');
  const [autoInit, setAutoInit] = useState(true);
  const [isPrivate, setIsPrivate] = useState(false);
  const [pending, setPending] = useState(false);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    const body = {
      name: String(d.get('name')),
      description: String(d.get('description') ?? ''),
      visibility: isPrivate ? 'private' : 'public',
      autoInit,
      readme: autoInit,
      ...(autoInit && d.get('gitignore') ? { gitignore: String(d.get('gitignore')) } : {}),
      ...(autoInit && d.get('license') ? { license: String(d.get('license')) } : {}),
      ...(d.get('defaultBranch') ? { defaultBranch: String(d.get('defaultBranch')) } : {}),
      isTemplate: d.get('isTemplate') === 'on',
    };
    setPending(true);
    try {
      const repo = await api.post<{ owner: { username: string }; name: string }>(owner ? `/orgs/${encodeURIComponent(owner)}/repos` : '/user/repos', body);
      router.push(`/${repo.owner.username}/${repo.name}`);
      router.refresh();
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <Form onSubmit={submit} className="flex flex-col gap-4">
      {orgs.length ? (
        <Select value={owner} onChange={(v) => setOwner(String(v))}>
          <Label>{t('owner')}</Label>
          <Select.Trigger>
            <Select.Value />
            <Select.Indicator />
          </Select.Trigger>
          <Select.Popover>
            <ListBox>
              <ListBox.Item id="" textValue="me">
                {/* The empty id selects the personal account */}
                {t('personalAccount')}
              </ListBox.Item>
              {orgs.map((o) => (
                <ListBox.Item key={o} id={o} textValue={o}>
                  {o}
                </ListBox.Item>
              ))}
            </ListBox>
          </Select.Popover>
        </Select>
      ) : null}
      <TextField name="name" isRequired>
        <Label>{t('repoName')}</Label>
        <Input autoFocus className="font-mono" data-testid="repo-name" placeholder={t('repoNamePlaceholder')} />
      </TextField>
      <TextField name="description">
        <Label>{tc('description')}</Label>
        <TextArea rows={2} data-testid="repo-description" />
      </TextField>
      <Switch isSelected={isPrivate} onChange={setIsPrivate}>
        <Switch.Content>
          <Switch.Control>
            <Switch.Thumb />
          </Switch.Control>
          {t('makePrivate')}
        </Switch.Content>
      </Switch>
      <Checkbox isSelected={autoInit} onChange={setAutoInit}>
        <Checkbox.Content>
          <Checkbox.Control>
            <Checkbox.Indicator />
          </Checkbox.Control>
          {t('initReadme')}
        </Checkbox.Content>
      </Checkbox>
      {autoInit ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1 text-sm">
            <Label>{t('gitignoreTemplate')}</Label>
            <Select name="gitignore" defaultValue="">
              <Select.Trigger>
                <Select.Value />
                <Select.Indicator />
              </Select.Trigger>
              <Select.Popover>
                <ListBox>
                  <ListBox.Item id="" textValue={tc('none')}>
                    {tc('none')}
                  </ListBox.Item>
                  {templates.gitignore.map((g) => (
                    <ListBox.Item key={g} id={g} textValue={g}>
                      {g}
                    </ListBox.Item>
                  ))}
                </ListBox>
              </Select.Popover>
            </Select>
          </div>
          <div className="flex flex-col gap-1 text-sm">
            <Label>{t('license')}</Label>
            <Select name="license" defaultValue="">
              <Select.Trigger>
                <Select.Value />
                <Select.Indicator />
              </Select.Trigger>
              <Select.Popover>
                <ListBox>
                  <ListBox.Item id="" textValue={tc('none')}>
                    {tc('none')}
                  </ListBox.Item>
                  {templates.licenses.map((l) => (
                    <ListBox.Item key={l.id} id={l.id} textValue={l.name}>
                      {l.name}
                    </ListBox.Item>
                  ))}
                </ListBox>
              </Select.Popover>
            </Select>
          </div>
        </div>
      ) : null}
      <TextField name="defaultBranch">
        <Label>{t('defaultBranch')}</Label>
        <Input className="font-mono" placeholder={t('defaultBranchPlaceholder')} />
      </TextField>
      <Checkbox name="isTemplate">
        <Checkbox.Content>
          <Checkbox.Control>
            <Checkbox.Indicator />
          </Checkbox.Control>
          {t('makeTemplate')}
        </Checkbox.Content>
      </Checkbox>
      <Button type="submit" className="self-start" isPending={pending} data-testid="create-repo">
        {tc('create')}
      </Button>
    </Form>
  );
}
