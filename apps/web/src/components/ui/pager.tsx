'use client';

import { Pagination } from '@heroui/react';
import { usePathname, useSearchParams } from 'next/navigation';
import NextLink from 'next/link';
import { useTranslations } from 'next-intl';

/** Page navigation that keeps the other query parameters */
export function Pager({ page, total, limit }: { page: number; total: number; limit: number }) {
  const t = useTranslations('common');
  const pathname = usePathname();
  const params = useSearchParams();
  // total = -1 means "unknown" (filters); then only previous/next are shown
  const pages = total >= 0 ? Math.max(1, Math.ceil(total / limit)) : page + 1;
  if (pages <= 1 && page <= 1) return null;
  const href = (p: number) => {
    const q = new URLSearchParams(params.toString());
    q.set('page', String(p));
    return `${pathname}?${q.toString()}`;
  };
  const nums = Array.from(new Set([1, page - 1, page, page + 1, pages].filter((n) => n >= 1 && n <= pages))).sort((a, b) => a - b);
  return (
    <Pagination className="mt-6 justify-center" aria-label={t('pageOf', { page, pages })}>
      <Pagination.Content>
        <Pagination.Item>
          <NextLink href={href(Math.max(1, page - 1))} aria-disabled={page <= 1} className={`pagination__link ${page <= 1 ? 'pointer-events-none opacity-40' : ''}`}>
            {t('previous')}
          </NextLink>
        </Pagination.Item>
        {nums.map((n, i) => (
          <Pagination.Item key={n}>
            {i > 0 && n - (nums[i - 1] ?? n) > 1 ? <Pagination.Ellipsis /> : null}
            <NextLink href={href(n)} aria-current={n === page ? 'page' : undefined} className={`pagination__link ${n === page ? 'pagination__link--active bg-accent text-accent-foreground' : ''}`}>
              {n}
            </NextLink>
          </Pagination.Item>
        ))}
        <Pagination.Item>
          <NextLink href={href(page + 1)} aria-disabled={page >= pages} className={`pagination__link ${page >= pages ? 'pointer-events-none opacity-40' : ''}`}>
            {t('next')}
          </NextLink>
        </Pagination.Item>
      </Pagination.Content>
    </Pagination>
  );
}
