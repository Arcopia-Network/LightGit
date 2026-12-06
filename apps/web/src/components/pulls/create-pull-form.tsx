'use client';

import { Button, Card, Form, Input, Label, TextField, toast } from '@heroui/react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import { MarkdownEditor } from '@/components/markdown/editor';

export function CreatePullForm({ owner, repo, base, head, defaultTitle, defaultBody }: { owner: string; repo: string; base: string; head: string; defaultTitle: string; defaultBody: string; canTriage: boolean }) {
  const t = useTranslations('pulls');
  const router = useRouter();
  const [title, setTitle] = useState(defaultTitle);
  const [body, setBody] = useState(defaultBody);
  const [pending, setPending] = useState<false | 'open' | 'draft'>(false);

  const submit = async (isDraft: boolean) => {
    if (!title.trim()) return;
    setPending(isDraft ? 'draft' : 'open');
    try {
      const pr = await api.post<{ number: number }>(`/repos/${owner}/${repo}/pulls`, { title, body, base, head, isDraft });
      router.push(`/${owner}/${repo}/pulls/${pr.number}`);
    } catch (err) {
      toast.danger(errorMessage(err));
      setPending(false);
    }
  };

  return (
    <Card className="p-2" data-testid="create-pull">
      <Card.Header>
        <Card.Title>{t('createTitle')}</Card.Title>
      </Card.Header>
      <Card.Content>
        <Form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void submit(false);
          }}
        >
          <TextField value={title} onChange={setTitle} isRequired name="title">
            <Label>{t('title')}</Label>
            <Input />
          </TextField>
          <MarkdownEditor value={body} onChange={setBody} context={`${owner}/${repo}`} rows={8} />
          <div className="flex justify-end gap-2">
            <Button variant="secondary" isPending={pending === 'draft'} isDisabled={Boolean(pending)} onPress={() => void submit(true)}>
              {t('createDraft')}
            </Button>
            <Button type="submit" isPending={pending === 'open'} isDisabled={Boolean(pending)} data-testid="create-pull-submit">
              {t('newPull')}
            </Button>
          </div>
        </Form>
      </Card.Content>
    </Card>
  );
}
