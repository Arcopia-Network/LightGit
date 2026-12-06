import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import NextLink from 'next/link';
import { serverApi } from '@/lib/server';
import { AdminUsers } from '@/components/admin/admin-users';

interface AdminUser {
  id: string;
  username: string;
  fullName: string;
  email: string | null;
  type: string;
  isAdmin: boolean;
  isActive: boolean;
  isRestricted: boolean;
  visibility: string;
  createdAt: string;
  lastLoginAt: string | null;
}

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('admin'))('users') };
}

export default async function AdminUsersPage({ searchParams }: { searchParams: Promise<{ q?: string; page?: string }> }) {
  const sp = await searchParams;
  const page = Math.max(1, Number(sp.page ?? 1) || 1);
  const list = await (await serverApi()).page<AdminUser>('/admin/users', { q: sp.q, page, limit: 30 });
  const [t, tc] = await Promise.all([getTranslations('admin'), getTranslations('common')]);
  return (
    <div className="flex flex-col gap-4" data-testid="admin-users">
      <form action="/admin/users" className="flex flex-wrap items-center gap-2">
        <input
          name="q"
          defaultValue={sp.q ?? ''}
          placeholder={t('search')}
          aria-label={t('search')}
          className="h-9 w-64 rounded-xl border border-separator bg-surface px-3 text-sm outline-none focus:border-accent"
          data-testid="admin-user-search"
        />
        <button type="submit" className="button button--secondary button--sm">
          {tc('search')}
        </button>
        <NextLink href="/admin/users/new" className="button button--primary button--sm ml-auto" data-testid="admin-new-user">
          {t('newUser')}
        </NextLink>
      </form>
      <AdminUsers initial={list} />
    </div>
  );
}
