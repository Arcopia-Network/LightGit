'use client';

import useSWR from 'swr';
import { useEffect, useRef } from 'react';
import { api } from '@/lib/api';
import { CodeSkeleton } from '@/components/ui/skeletons';

export interface MarkdownProps {
  text: string;
  /** owner/repo for #123 links and relative paths */
  context?: string;
  ref?: string;
  path?: string;
  className?: string;
  /** Called with (taskIndex, checked) when a task-list checkbox is toggled */
  onToggleTask?: (index: number, checked: boolean) => void;
  /** Pre-rendered HTML (from a Server Component) avoids the client round trip */
  initialHtml?: string;
}

/**
 * Renders Markdown through the API's sanitizing renderer (GFM, task lists,
 * @mentions, #refs, Shiki dual-theme code). HTML comes back sanitized.
 */
export function Markdown({ text, context, ref, path, className, onToggleTask, initialHtml }: MarkdownProps) {
  const key = text.trim() ? ['md', text, context ?? '', ref ?? '', path ?? '', Boolean(onToggleTask)] : null;
  const { data, isLoading } = useSWR(
    key,
    () => api.post<{ html: string }>('/markdown', { text, context, ref, path, interactiveTasks: Boolean(onToggleTask) }).then((r) => r.html),
    { fallbackData: initialHtml, revalidateOnMount: !initialHtml },
  );
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = host.current;
    if (!el || !onToggleTask) return;
    const handler = (e: Event) => {
      const target = e.target as HTMLInputElement;
      if (target.tagName !== 'INPUT' || target.type !== 'checkbox') return;
      const idx = Number(target.dataset.taskIndex);
      if (Number.isFinite(idx)) onToggleTask(idx, target.checked);
    };
    el.addEventListener('change', handler);
    return () => el.removeEventListener('change', handler);
  }, [onToggleTask, data]);

  if (!text.trim()) return null;
  if (isLoading && !data) return <CodeSkeleton lines={3} />;
  return <div ref={host} className={`markdown-body ${className ?? ''}`} dangerouslySetInnerHTML={{ __html: data ?? '' }} />;
}
