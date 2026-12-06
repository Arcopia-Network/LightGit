'use client';

import { Button, Card, Checkbox, Form, Input, Label, TextField, toast } from '@heroui/react';
import { ArrowUpFromLine, TrashBin } from '@gravity-ui/icons';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { api, encodePath, errorMessage } from '@/lib/api';
import type { Release } from '@/lib/types';
import { MarkdownEditor } from '@/components/markdown/editor';
import { Confirm } from '@/components/ui/confirm';
import { formatBytes } from '@/lib/format';

/** Create or edit a release; new binaries are uploaded as multipart after saving */
export function ReleaseForm({ owner, repo, defaultTarget, existingTags, release, initialTag }: { owner: string; repo: string; defaultTarget: string; existingTags: string[]; release?: Release; initialTag?: string }) {
  const t = useTranslations('releases');
  const tc = useTranslations('common');
  const router = useRouter();
  const [tagName, setTagName] = useState(release?.tagName ?? initialTag ?? '');
  const [target, setTarget] = useState(release?.target || defaultTarget);
  const [title, setTitle] = useState(release?.title ?? '');
  const [body, setBody] = useState(release?.body ?? '');
  const [isPrerelease, setPrerelease] = useState(release?.isPrerelease ?? false);
  const [files, setFiles] = useState<File[]>([]);
  const [pending, setPending] = useState<false | 'publish' | 'draft'>(false);
  const base = `/repos/${owner}/${repo}/releases`;
  const tagExists = existingTags.includes(tagName);

  const save = async (isDraft: boolean) => {
    setPending(isDraft ? 'draft' : 'publish');
    try {
      const payload = { tagName, target: tagExists ? undefined : target, title, body, isPrerelease, isDraft };
      const r = release ? await api.patch<Release>(`${base}/${release.id}`, payload) : await api.post<Release>(base, payload);
      if (files.length) {
        const form = new FormData();
        for (const f of files) form.append('file', f, f.name);
        await api.request(`${base}/${r.id}/assets`, { method: 'POST', body: form });
        toast.success(t('assetUploaded', { count: files.length }));
      }
      router.push(isDraft ? `/${owner}/${repo}/releases` : `/${owner}/${repo}/releases/tag/${encodePath(r.tagName)}`);
      router.refresh();
    } catch (err) {
      toast.danger(errorMessage(err));
      setPending(false);
    }
  };

  return (
    <Card className="p-2" data-testid="release-form">
      <Card.Header>
        <Card.Title>{release ? release.title : t('newRelease')}</Card.Title>
      </Card.Header>
      <Card.Content>
        <Form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void save(false);
          }}
        >
          <datalist id="release-tags">
            {existingTags.map((tag) => (
              <option key={tag} value={tag} />
            ))}
          </datalist>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <TextField value={tagName} onChange={setTagName} isRequired isReadOnly={Boolean(release && !release.isDraft)} name="tagName">
              <Label>{t('tag')}</Label>
              <Input className="font-mono" list="release-tags" placeholder="v1.0.0" />
            </TextField>
            <TextField value={target} onChange={setTarget} isDisabled={tagExists} name="target">
              <Label>{t('target')}</Label>
              <Input className="font-mono" />
            </TextField>
          </div>
          <p className="-mt-2 text-xs text-muted">{t('tagHelp')}</p>
          <TextField value={title} onChange={setTitle} name="title">
            <Label>{t('releaseTitle')}</Label>
            <Input placeholder={tagName} />
          </TextField>
          <MarkdownEditor value={body} onChange={setBody} context={`${owner}/${repo}`} rows={10} ariaLabel={t('notes')} />
          {release?.assets.length ? (
            <ul className="divide-y divide-separator rounded-xl border border-separator text-sm">
              {release.assets.map((a) => (
                <li key={a.id} className="flex items-center gap-3 px-3 py-2">
                  <span className="flex-1 truncate">{a.name}</span>
                  <span className="text-xs text-muted">{formatBytes(a.size)}</span>
                  <Button
                    isIconOnly
                    size="sm"
                    variant="ghost"
                    aria-label={tc('delete')}
                    onPress={async () => {
                      try {
                        await api.del(`${base}/${release.id}/assets/${a.id}`);
                        router.refresh();
                      } catch (err) {
                        toast.danger(errorMessage(err));
                      }
                    }}
                  >
                    <TrashBin className="size-4 text-danger" />
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
          <label
            className="flex cursor-pointer flex-col items-center gap-2 rounded-xl border-2 border-dashed border-separator px-4 py-6 text-center text-sm text-muted hover:border-accent"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              setFiles((f) => [...f, ...Array.from(e.dataTransfer.files)]);
            }}
          >
            <ArrowUpFromLine className="size-5" />
            {t('uploadAssets')}
            <input type="file" multiple className="sr-only" onChange={(e) => setFiles((f) => [...f, ...Array.from(e.target.files ?? [])])} data-testid="release-files" />
            {files.length ? (
              <ul className="font-mono text-xs text-foreground">
                {files.map((f) => (
                  <li key={f.name}>
                    {f.name} · {formatBytes(f.size)}
                  </li>
                ))}
              </ul>
            ) : null}
          </label>
          <Checkbox isSelected={isPrerelease} onChange={setPrerelease}>
            <Checkbox.Content>
              <Checkbox.Control>
                <Checkbox.Indicator />
              </Checkbox.Control>
              {t('isPrerelease')}
            </Checkbox.Content>
          </Checkbox>
          <div className="flex items-center gap-2">
            {release ? (
              <Confirm
                trigger={<Button variant="danger-soft">{t('deleteRelease')}</Button>}
                title={`${t('deleteRelease')}: ${release.title}?`}
                confirmLabel={tc('delete')}
                onConfirm={async () => {
                  try {
                    await api.del(`${base}/${release.id}`);
                    router.push(`/${owner}/${repo}/releases`);
                    router.refresh();
                  } catch (err) {
                    toast.danger(errorMessage(err));
                  }
                }}
              />
            ) : null}
            <Button variant="secondary" className="ml-auto" isPending={pending === 'draft'} isDisabled={Boolean(pending) || !tagName} onPress={() => void save(true)}>
              {t('isDraft')}
            </Button>
            <Button type="submit" isPending={pending === 'publish'} isDisabled={Boolean(pending) || !tagName} data-testid="publish-release">
              {t('publish')}
            </Button>
          </div>
        </Form>
      </Card.Content>
    </Card>
  );
}
