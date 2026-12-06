'use client';

import { Button, Dropdown, Label, toast } from '@heroui/react';
import { Ellipsis, Pencil, TrashBin, Link as LinkIcon } from '@gravity-ui/icons';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import type { Comment } from '@/lib/types';
import { Markdown } from '@/components/markdown/markdown';
import { MarkdownEditor } from '@/components/markdown/editor';
import { UserAvatar } from '@/components/ui/user-avatar';
import { RelativeTime } from '@/components/ui/time';
import { useSession } from '@/components/layout/session';
import { Reactions } from './reactions';

interface Props {
  owner: string;
  repo: string;
  /** For the issue body itself: endpoints differ */
  body: string;
  author: Comment['author'];
  createdAt: string;
  editedAt?: string | null;
  reactions: Comment['reactions'];
  reactionEndpoint: string;
  /** PATCH endpoint for editing; field name of the body in the request */
  editEndpoint?: string;
  editField?: 'body';
  deleteEndpoint?: string;
  canModerate: boolean;
  anchorId: string;
  onDeleted?: () => void;
  onEdited?: (body: string) => void;
  isIssueBody?: boolean;
  /** Task-list toggling (issue body only) */
  onToggleTask?: (index: number, checked: boolean) => void;
}

export function CommentCard(p: Props) {
  const t = useTranslations('issues');
  const tc = useTranslations('common');
  const { user } = useSession();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(p.body);
  const [body, setBody] = useState(p.body);
  const [pending, setPending] = useState(false);
  const mine = user && p.author && user.id === p.author.id;
  const canEdit = Boolean(p.editEndpoint) && (mine || p.canModerate);
  const canDelete = Boolean(p.deleteEndpoint) && (mine || p.canModerate);

  const save = async () => {
    setPending(true);
    try {
      await api.patch(p.editEndpoint!, { body: draft });
      setBody(draft);
      setEditing(false);
      p.onEdited?.(draft);
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <div id={p.anchorId} className="flex gap-3 scroll-mt-24" data-testid={p.isIssueBody ? 'issue-body' : 'comment'}>
      <div className="hidden sm:block">
        <UserAvatar user={p.author ?? { username: 'ghost', avatarUrl: null }} px={36} link={Boolean(p.author)} />
      </div>
      <div className="min-w-0 flex-1 overflow-hidden rounded-2xl border border-separator bg-surface">
        <div className={`flex items-center gap-2 border-b border-separator px-4 py-2 text-sm ${mine ? 'bg-accent/5' : 'bg-default/40'}`}>
          <span className="font-semibold">{p.author?.username ?? 'ghost'}</span>
          <a href={`#${p.anchorId}`} className="text-muted hover:underline">
            <RelativeTime date={p.createdAt} />
          </a>
          {p.editedAt ? <span className="text-xs text-muted">· {t('edited')}</span> : null}
          {canEdit || canDelete ? (
            <Dropdown>
              <Button isIconOnly size="sm" variant="ghost" className="ml-auto" aria-label={tc('more')}>
                <Ellipsis className="size-4" />
              </Button>
              <Dropdown.Popover placement="bottom end">
                <Dropdown.Menu
                  aria-label={tc('more')}
                  onAction={async (k) => {
                    if (k === 'edit') {
                      setDraft(body);
                      setEditing(true);
                    } else if (k === 'link') {
                      await navigator.clipboard.writeText(`${location.origin}${location.pathname}#${p.anchorId}`);
                      toast.success(tc('copied'));
                    } else if (k === 'delete') {
                      try {
                        await api.del(p.deleteEndpoint!);
                        p.onDeleted?.();
                      } catch (err) {
                        toast.danger(errorMessage(err));
                      }
                    }
                  }}
                >
                  <Dropdown.Item id="link" textValue={tc('copy')}>
                    <LinkIcon className="size-4" />
                    <Label>{tc('copy')}</Label>
                  </Dropdown.Item>
                  {canEdit ? (
                    <Dropdown.Item id="edit" textValue={tc('edit')}>
                      <Pencil className="size-4" />
                      <Label>{tc('edit')}</Label>
                    </Dropdown.Item>
                  ) : null}
                  {canDelete ? (
                    <Dropdown.Item id="delete" textValue={tc('delete')} variant="danger">
                      <TrashBin className="size-4" />
                      <Label>{t('deleteComment')}</Label>
                    </Dropdown.Item>
                  ) : null}
                </Dropdown.Menu>
              </Dropdown.Popover>
            </Dropdown>
          ) : null}
        </div>
        <div className="px-4 py-3">
          {editing ? (
            <div className="flex flex-col gap-2">
              <MarkdownEditor value={draft} onChange={setDraft} context={`${p.owner}/${p.repo}`} autoFocus onSubmit={() => void save()} />
              <div className="flex justify-end gap-2">
                <Button size="sm" variant="tertiary" onPress={() => setEditing(false)}>
                  {tc('cancel')}
                </Button>
                <Button size="sm" isPending={pending} onPress={() => void save()}>
                  {tc('save')}
                </Button>
              </div>
            </div>
          ) : body.trim() ? (
            <Markdown text={body} context={`${p.owner}/${p.repo}`} onToggleTask={canEdit ? p.onToggleTask : undefined} />
          ) : (
            <p className="text-sm italic text-muted">{t('noDescription')}</p>
          )}
          <div className="mt-3">
            <Reactions endpoint={p.reactionEndpoint} initial={p.reactions} />
          </div>
        </div>
      </div>
    </div>
  );
}
