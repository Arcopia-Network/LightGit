'use client';

import { Button, Popover, Tooltip, toast } from '@heroui/react';
import { FaceSmile } from '@gravity-ui/icons';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { api, errorMessage } from '@/lib/api';
import type { Reaction } from '@/lib/types';
import { useSession } from '@/components/layout/session';

type ReactionName = '+1' | '-1' | 'laugh' | 'hooray' | 'confused' | 'heart' | 'rocket' | 'eyes';

export const REACTION_EMOJI: Record<string, string> = { '+1': '👍', '-1': '👎', laugh: '😄', hooray: '🎉', confused: '😕', heart: '❤️', rocket: '🚀', eyes: '👀' };

/** Reaction bar; `endpoint` is the API path accepting PUT/DELETE { content } */
export function Reactions({ endpoint, initial }: { endpoint: string; initial: Reaction[] }) {
  const { user } = useSession();
  const [list, setList] = useState(initial);
  const [open, setOpen] = useState(false);
  const t = useTranslations('issues');

  const toggle = async (content: string) => {
    if (!user) return;
    const current = list.find((r) => r.content === content);
    const adding = !current?.viewerReacted;
    // optimistic update
    setList((prev) => {
      const next = prev.map((r) => (r.content === content ? { ...r, count: r.count + (adding ? 1 : -1), viewerReacted: adding, users: adding ? [...r.users, user.username] : r.users.filter((u) => u !== user.username) } : r));
      if (!current && adding) next.push({ content, count: 1, users: [user.username], viewerReacted: true });
      return next.filter((r) => r.count > 0);
    });
    setOpen(false);
    try {
      await api.request(endpoint, { method: adding ? 'PUT' : 'DELETE', body: { content } });
    } catch (err) {
      toast.danger(errorMessage(err));
      setList(initial);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-1.5" data-testid="reactions">
      <AnimatePresence initial={false}>
        {list.map((r) => (
          <motion.span key={r.content} layout initial={{ scale: 0.6, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.6, opacity: 0 }}>
            <Tooltip delay={300}>
              <button
                type="button"
                onClick={() => void toggle(r.content)}
                className={`flex h-7 items-center gap-1 rounded-full border px-2 text-xs transition-colors ${r.viewerReacted ? 'border-accent bg-accent/10 text-accent' : 'border-separator hover:bg-default'}`}
                aria-pressed={r.viewerReacted}
                data-testid={`reaction-${r.content}`}
              >
                <span>{REACTION_EMOJI[r.content] ?? r.content}</span>
                <span className="tabular-nums">{r.count}</span>
              </button>
              <Tooltip.Content>{r.users.join(', ')}</Tooltip.Content>
            </Tooltip>
          </motion.span>
        ))}
      </AnimatePresence>
      {user ? (
        <Popover isOpen={open} onOpenChange={setOpen}>
          <Button isIconOnly size="sm" variant="ghost" aria-label={t('addReaction')} className="size-7 min-w-7 rounded-full" data-testid="add-reaction">
            <FaceSmile className="size-4" />
          </Button>
          <Popover.Content placement="top">
            <Popover.Dialog aria-label={t('pickReaction')} className="flex gap-1 p-1.5">
              {Object.entries(REACTION_EMOJI).map(([k, e]) => (
                <button key={k} type="button" onClick={() => void toggle(k)} className="flex size-8 items-center justify-center rounded-lg text-lg transition-transform hover:scale-125 hover:bg-default" aria-label={t(`reactionNames.${k as ReactionName}`)} data-testid={`pick-${k}`}>
                  {e}
                </button>
              ))}
            </Popover.Dialog>
          </Popover.Content>
        </Popover>
      ) : null}
    </div>
  );
}
