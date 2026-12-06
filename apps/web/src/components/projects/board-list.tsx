'use client';

import { Button, Card, Form, Input, Label, ListBox, Modal, Select, TextField, toast } from '@heroui/react';
import { LayoutColumns3, Plus } from '@gravity-ui/icons';
import NextLink from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '@/lib/api';
import type { Board, BoardSummary } from '@/lib/types';
import { Empty } from '@/components/ui/empty';
import { RelativeTime } from '@/components/ui/time';
import { Stagger, StaggerItem } from '@/components/ui/motion';

export function BoardList({ owner, repo, boards, canEdit }: { owner: string; repo: string; boards: BoardSummary[]; canEdit: boolean }) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [template, setTemplate] = useState<string>('basic_kanban');
  const [pending, setPending] = useState(false);

  const create = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    setPending(true);
    try {
      const b = await api.post<Board>(`/repos/${owner}/${repo}/boards`, { title: String(d.get('title')), description: String(d.get('description') ?? ''), template });
      router.push(`/${owner}/${repo}/projects/${b.id}`);
    } catch (err) {
      toast.danger(errorMessage(err));
      setPending(false);
    }
  };

  return (
    <div>
      <div className="mb-4 flex items-center justify-between">
        <h1 className="text-lg font-semibold">{t('title')}</h1>
        {canEdit ? (
          <Modal isOpen={open} onOpenChange={setOpen}>
            <Button size="sm" data-testid="new-board">
              <Plus className="size-4" />
              {t('newBoard')}
            </Button>
            <Modal.Backdrop>
              <Modal.Container>
                <Modal.Dialog className="sm:max-w-md">
                  <Modal.CloseTrigger />
                  <Modal.Header>
                    <Modal.Heading>{t('newBoard')}</Modal.Heading>
                  </Modal.Header>
                  <Form onSubmit={create}>
                    <Modal.Body className="flex flex-col gap-4">
                      <TextField name="title" isRequired autoFocus>
                        <Label>{t('boardTitle')}</Label>
                        <Input />
                      </TextField>
                      <TextField name="description">
                        <Label>{tc('description')}</Label>
                        <Input />
                      </TextField>
                      <Select value={template} onChange={(v) => setTemplate(String(v))}>
                        <Label>{t('template')}</Label>
                        <Select.Trigger>
                          <Select.Value />
                          <Select.Indicator />
                        </Select.Trigger>
                        <Select.Popover>
                          <ListBox>
                            <ListBox.Item id="basic_kanban" textValue={t('templateBasic')}>
                              {t('templateBasic')}
                            </ListBox.Item>
                            <ListBox.Item id="bugs_triage" textValue={t('templateBugs')}>
                              {t('templateBugs')}
                            </ListBox.Item>
                            <ListBox.Item id="none" textValue={t('templateNone')}>
                              {t('templateNone')}
                            </ListBox.Item>
                          </ListBox>
                        </Select.Popover>
                      </Select>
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
      {boards.length === 0 ? (
        <Empty icon={<LayoutColumns3 />} title={t('empty')} />
      ) : (
        <Stagger className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
          {boards.map((b) => (
            <StaggerItem key={b.id}>
              <NextLink href={`/${owner}/${repo}/projects/${b.id}`} data-testid="board-card">
                <Card className="h-full p-4 transition-shadow hover:shadow-lg">
                  <Card.Header>
                    <Card.Title className="flex items-center gap-2">
                      <LayoutColumns3 className="size-4 text-accent" />
                      {b.title}
                    </Card.Title>
                    {b.description ? <Card.Description>{b.description}</Card.Description> : null}
                  </Card.Header>
                  <Card.Footer className="text-xs text-muted">
                    {t('cards', { count: b.cards })} · <RelativeTime date={b.updatedAt} />
                  </Card.Footer>
                </Card>
              </NextLink>
            </StaggerItem>
          ))}
        </Stagger>
      )}
    </div>
  );
}
