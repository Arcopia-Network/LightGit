'use client';

import { Button, Chip, Form, Input, Label, Modal, TextField, toast } from '@heroui/react';
import { Plus, Tag as TagIcon, TrashBin, ArrowDownToLine } from '@gravity-ui/icons';
import NextLink from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useState, type FormEvent } from 'react';
import { api, encodePath, errorMessage } from '@/lib/api';
import type { Tag } from '@/lib/types';
import { treeUrl } from '@/lib/paths';
import { RelativeTime } from '@/components/ui/time';
import { Confirm } from '@/components/ui/confirm';
import { Empty } from '@/components/ui/empty';

export function TagList({ owner, repo, tags, canWrite, defaultBranch }: { owner: string; repo: string; tags: Tag[]; branches: string[]; canWrite: boolean; defaultBranch: string }) {
  const t = useTranslations('branches');
  const tc = useTranslations('common');
  const tr = useTranslations('releases');
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const base = `/repos/${owner}/${repo}`;

  const create = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    setPending(true);
    try {
      await api.post(`${base}/tags`, { name: String(d.get('name')), target: String(d.get('target') ?? '') || undefined, message: String(d.get('message') ?? '') || undefined });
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
        <h1 className="text-lg font-semibold">{t('tagsTitle')}</h1>
        {canWrite ? (
          <Modal isOpen={open} onOpenChange={setOpen}>
            <Button size="sm">
              <Plus className="size-4" />
              {t('newTag')}
            </Button>
            <Modal.Backdrop>
              <Modal.Container>
                <Modal.Dialog className="sm:max-w-md">
                  <Modal.CloseTrigger />
                  <Modal.Header>
                    <Modal.Heading>{t('newTag')}</Modal.Heading>
                  </Modal.Header>
                  <Form onSubmit={create}>
                    <Modal.Body className="flex flex-col gap-4">
                      <TextField name="name" isRequired autoFocus>
                        <Label>{t('tagName')}</Label>
                        <Input className="font-mono" placeholder="v1.0.0" />
                      </TextField>
                      <TextField name="target" defaultValue={defaultBranch}>
                        <Label>{t('from')}</Label>
                        <Input className="font-mono" />
                      </TextField>
                      <TextField name="message">
                        <Label>{t('tagMessage')}</Label>
                        <Input />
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
      {tags.length === 0 ? (
        <Empty icon={<TagIcon />} title={tc('emptyTitle')} />
      ) : (
        <ul className="divide-y divide-separator overflow-hidden rounded-2xl border border-separator bg-surface">
          {tags.map((tag) => (
            <li key={tag.name} className="flex items-center gap-3 px-4 py-3">
              <TagIcon className="size-4 text-muted" />
              <NextLink href={treeUrl(owner, repo, tag.name)} className="font-mono text-sm font-semibold hover:text-accent hover:underline">
                {tag.name}
              </NextLink>
              {tag.release ? (
                <NextLink href={`/${owner}/${repo}/releases/tag/${encodePath(tag.name)}`}>
                  <Chip size="sm" variant="soft" color="success">
                    {tr('title')}
                  </Chip>
                </NextLink>
              ) : null}
              {tag.annotated && tag.message ? <span className="truncate text-xs text-muted">{tag.message}</span> : null}
              <span className="ml-auto flex items-center gap-3 text-xs text-muted">
                {tag.date ? <RelativeTime date={tag.date} /> : null}
                <NextLink href={`/${owner}/${repo}/commit/${tag.commitSha}`} className="font-mono hover:text-accent">
                  {tag.commitSha.slice(0, 7)}
                </NextLink>
                <a href={`/api/v1${base}/archive/${encodeURIComponent(tag.name)}.zip`} className="button button--ghost button--sm button--icon-only" aria-label={tr('downloadZip', { name: tag.name })}>
                  <ArrowDownToLine className="size-4" />
                </a>
                {canWrite ? (
                  <Confirm
                    trigger={
                      <Button isIconOnly size="sm" variant="ghost" aria-label={tc('delete')}>
                        <TrashBin className="size-4 text-danger" />
                      </Button>
                    }
                    title={`${tc('delete')} ${tag.name}?`}
                    confirmLabel={tc('delete')}
                    onConfirm={async () => {
                      try {
                        await api.del(`${base}/tags/${encodePath(tag.name)}`);
                        router.refresh();
                      } catch (err) {
                        toast.danger(errorMessage(err));
                      }
                    }}
                  />
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
