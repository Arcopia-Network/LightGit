'use client';

import { Alert, Button, Card, Form, Input, Label, TextField, toast } from '@heroui/react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { api, ApiError, errorMessage } from '@/lib/api';
import type { WikiPage } from '@/lib/types';
import { MarkdownEditor } from '@/components/markdown/editor';
import { Confirm } from '@/components/ui/confirm';

/** Create / edit a wiki page; edits send the blob sha for optimistic locking (409 on conflict) */
export function WikiEditor({ owner, repo, page }: { owner: string; repo: string; page?: WikiPage }) {
  const t = useTranslations('wiki');
  const tc = useTranslations('common');
  const router = useRouter();
  const [title, setTitle] = useState(page?.title ?? '');
  const [content, setContent] = useState(page?.content ?? '');
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState(false);
  const [conflict, setConflict] = useState(false);
  const base = `/repos/${owner}/${repo}/wiki/pages`;

  const save = async () => {
    setPending(true);
    setConflict(false);
    try {
      const res = page
        ? await api.put<{ slug: string }>(`${base}/${encodeURIComponent(page.slug)}`, { title, content, message, sha: page.sha })
        : await api.post<{ slug: string }>(base, { title, content, message });
      router.push(`/${owner}/${repo}/wiki/${encodeURIComponent(res.slug)}`);
      router.refresh();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) setConflict(true);
      else toast.danger(errorMessage(err));
      setPending(false);
    }
  };

  return (
    <Card className="p-2" data-testid="wiki-editor">
      <Card.Header>
        <Card.Title>{page ? t('editPage') : t('newPage')}</Card.Title>
      </Card.Header>
      <Card.Content>
        <Form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          {conflict ? (
            <Alert status="danger">
              <Alert.Indicator />
              <Alert.Content>
                <Alert.Description>{t('conflict')}</Alert.Description>
              </Alert.Content>
            </Alert>
          ) : null}
          <TextField value={title} onChange={setTitle} isRequired autoFocus={!page} name="title">
            <Label>{t('pageTitle')}</Label>
            <Input />
          </TextField>
          <MarkdownEditor value={content} onChange={setContent} context={`${owner}/${repo}`} rows={18} ariaLabel={t('content')} onSubmit={() => void save()} />
          <TextField value={message} onChange={setMessage} name="message">
            <Label>{t('editMessage')}</Label>
            <Input placeholder={page ? `Update ${page.title}` : `Create ${title || 'page'}`} />
          </TextField>
          <div className="flex items-center gap-2">
            {page ? (
              <Confirm
                trigger={
                  <Button variant="danger-soft" data-testid="wiki-delete">
                    {t('deletePage')}
                  </Button>
                }
                title={`${t('deletePage')}: ${page.title}?`}
                confirmLabel={tc('delete')}
                onConfirm={async () => {
                  try {
                    await api.del(`${base}/${encodeURIComponent(page.slug)}`);
                    router.push(`/${owner}/${repo}/wiki`);
                    router.refresh();
                  } catch (err) {
                    toast.danger(errorMessage(err));
                  }
                }}
              />
            ) : null}
            <Button variant="tertiary" className="ml-auto" onPress={() => router.back()}>
              {tc('cancel')}
            </Button>
            <Button type="submit" isPending={pending} data-testid="wiki-save">
              {t('savePage')}
            </Button>
          </div>
        </Form>
      </Card.Content>
    </Card>
  );
}
