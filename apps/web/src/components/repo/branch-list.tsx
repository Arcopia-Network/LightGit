'use client';

import { Button, Chip, Form, Input, Label, Modal, TextField, toast } from '@heroui/react';
import { BranchesDown, Plus, Shield, TrashBin, CodePullRequest } from '@gravity-ui/icons';
import NextLink from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useState, type FormEvent } from 'react';
import { api, encodePath, errorMessage } from '@/lib/api';
import type { Branch } from '@/lib/types';
import { treeUrl } from '@/lib/paths';
import { RelativeTime } from '@/components/ui/time';
import { Confirm } from '@/components/ui/confirm';
import { Empty } from '@/components/ui/empty';
import { Stagger, StaggerItem } from '@/components/ui/motion';

export function BranchList({ owner, repo, branches, canWrite, defaultBranch }: { owner: string; repo: string; branches: Branch[]; canWrite: boolean; defaultBranch: string }) {
  const t = useTranslations('branches');
  const tc = useTranslations('common');
  const tco = useTranslations('commits');
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const base = `/repos/${owner}/${repo}`;

  const create = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    const name = String(d.get('name') ?? '');
    setPending(true);
    try {
      await api.post(`${base}/branches`, { name, from: String(d.get('from') ?? '') || undefined });
      toast.success(t('created', { name }));
      setOpen(false);
      router.refresh();
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <div>
      <div className="mb-4 flex items-center justify-between">
        <h1 className="text-lg font-semibold">{t('title')}</h1>
        {canWrite ? (
          <Modal isOpen={open} onOpenChange={setOpen}>
            <Button size="sm" data-testid="new-branch">
              <Plus className="size-4" />
              {t('newBranch')}
            </Button>
            <Modal.Backdrop>
              <Modal.Container>
                <Modal.Dialog className="sm:max-w-md">
                  <Modal.CloseTrigger />
                  <Modal.Header>
                    <Modal.Heading>{t('newBranch')}</Modal.Heading>
                  </Modal.Header>
                  <Form onSubmit={create}>
                    <Modal.Body className="flex flex-col gap-4">
                      <TextField name="name" isRequired autoFocus>
                        <Label>{t('branchName')}</Label>
                        <Input className="font-mono" />
                      </TextField>
                      <TextField name="from" defaultValue={defaultBranch}>
                        <Label>{t('from')}</Label>
                        <Input className="font-mono" />
                      </TextField>
                    </Modal.Body>
                    <Modal.Footer>
                      <Button slot="close" variant="tertiary">
                        {tc('cancel')}
                      </Button>
                      <Button type="submit" isPending={pending}>
                        {tc('create')}
                      </Button>
                    </Modal.Footer>
                  </Form>
                </Modal.Dialog>
              </Modal.Container>
            </Modal.Backdrop>
          </Modal>
        ) : null}
      </div>
      {branches.length === 0 ? (
        <Empty icon={<BranchesDown />} title={tc('emptyTitle')} />
      ) : (
        <Stagger className="divide-y divide-separator overflow-hidden rounded-2xl border border-separator bg-surface">
          {branches.map((b) => (
            <StaggerItem key={b.name}>
              <div className="flex items-center gap-3 px-4 py-3" data-testid="branch-row">
                <BranchesDown className="size-4 text-muted" />
                <NextLink href={treeUrl(owner, repo, b.name)} className="font-mono text-sm font-semibold hover:text-accent hover:underline">
                  {b.name}
                </NextLink>
                {b.isDefault ? (
                  <Chip size="sm" variant="soft" color="accent">
                    {t('default')}
                  </Chip>
                ) : null}
                {b.protected ? (
                  <Chip size="sm" variant="soft">
                    <Shield className="size-3" />
                    {t('protected')}
                  </Chip>
                ) : null}
                <span className="hidden truncate text-xs text-muted md:inline">
                  {b.commit.title} · <RelativeTime date={b.commit.committer.date} />
                </span>
                <span className="ml-auto flex items-center gap-3 text-xs text-muted">
                  {!b.isDefault ? (
                    <span className="hidden font-mono sm:inline">
                      {tco('behind', { count: b.behind })} | {tco('ahead', { count: b.ahead })}
                    </span>
                  ) : null}
                  {!b.isDefault && canWrite ? (
                    <NextLink href={`/${owner}/${repo}/compare/${encodePath(defaultBranch)}...${encodePath(b.name)}`} className="button button--ghost button--sm" aria-label={tco('createPull')}>
                      <CodePullRequest className="size-4" />
                    </NextLink>
                  ) : null}
                  {!b.isDefault && canWrite ? (
                    <Confirm
                      trigger={
                        <Button isIconOnly size="sm" variant="ghost" aria-label={tc('delete')}>
                          <TrashBin className="size-4 text-danger" />
                        </Button>
                      }
                      title={t('deleteConfirm', { name: b.name })}
                      confirmLabel={tc('delete')}
                      onConfirm={async () => {
                        try {
                          await api.del(`${base}/branches/${encodePath(b.name)}`);
                          toast.success(t('deleted', { name: b.name }));
                          router.refresh();
                        } catch (err) {
                          toast.danger(errorMessage(err));
                        }
                      }}
                    />
                  ) : null}
                </span>
              </div>
            </StaggerItem>
          ))}
        </Stagger>
      )}
    </div>
  );
}
