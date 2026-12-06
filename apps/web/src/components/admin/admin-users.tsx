'use client';

import { Button, Chip, toast } from '@heroui/react';
import NextLink from 'next/link';
import { ShieldCheck, TrashBin, ArrowRotateRight, PersonXmark } from '@gravity-ui/icons';
import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api';
import type { Page } from '@/lib/types';
import { Pager } from '@/components/ui/pager';
import { Confirm } from '@/components/ui/confirm';
import { RelativeTime } from '@/components/ui/time';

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

/** User administration: promote, suspend, activate, reset 2FA, delete */
export function AdminUsers({ initial }: { initial: Page<AdminUser> }) {
  const t = useTranslations('admin');
  const tc = useTranslations('common');
  const router = useRouter();
  const [rows, setRows] = useState(initial.data);

  const patch = async (u: AdminUser, body: Record<string, unknown>) => {
    try {
      const updated = await api.patch<AdminUser>(`/admin/users/${encodeURIComponent(u.username)}`, body);
      setRows(rows.map((x) => (x.id === u.id ? { ...x, ...updated } : x)));
    } catch (err) {
      toast.danger(errorMessage(err));
    }
  };

  return (
    <>
      <ul className="divide-y divide-separator rounded-xl border border-separator bg-surface" data-testid="admin-user-rows">
        {rows.map((u) => (
          <li key={u.id} className="flex flex-wrap items-center gap-2 px-3 py-2" data-username={u.username}>
            <div className="min-w-0 flex-1">
              <NextLink href={`/${u.username}`} className="font-semibold hover:text-accent">
                {u.username}
              </NextLink>
              <div className="truncate text-xs text-muted">
                {u.email ?? '-'} · {u.type}
              </div>
            </div>
            {u.isAdmin ? (
              <Chip size="sm" variant="soft" color="accent">
                {t('makeAdmin')}
              </Chip>
            ) : null}
            {u.isRestricted ? (
              <Chip size="sm" variant="soft" color="warning">
                {t('restricted')}
              </Chip>
            ) : null}
            <Chip size="sm" variant="soft" color={u.isActive ? 'success' : 'danger'}>
              {u.isActive ? t('active') : tc('disabled')}
            </Chip>
            <span className="text-xs text-muted">
              {u.lastLoginAt ? <RelativeTime date={u.lastLoginAt} /> : t('never')}
            </span>
            <div className="flex items-center gap-1">
              <Button size="sm" variant="ghost" data-testid="toggle-admin" onPress={() => void patch(u, { isAdmin: !u.isAdmin })}>
                <ShieldCheck className="size-4" />
                {u.isAdmin ? tc('demote') : t('makeAdmin')}
              </Button>
              <Button size="sm" variant="ghost" data-testid="toggle-active" onPress={() => void patch(u, { isActive: !u.isActive })}>
                <PersonXmark className="size-4" />
                {u.isActive ? tc('suspend') : tc('activate')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                data-testid="reset-2fa"
                onPress={async () => {
                  try {
                    await api.post(`/admin/users/${encodeURIComponent(u.username)}/reset-2fa`);
                    toast.success(tc('saved'));
                  } catch (err) {
                    toast.danger(errorMessage(err));
                  }
                }}
              >
                <ArrowRotateRight className="size-4" />
                2FA
              </Button>
              <Confirm
                trigger={
                  <Button isIconOnly size="sm" variant="ghost" aria-label={tc('delete')} data-testid="delete-user">
                    <TrashBin className="size-4 text-danger" />
                  </Button>
                }
                title={`${tc('delete')} ${u.username}?`}
                confirmLabel={tc('delete')}
                typeToConfirm={u.username}
                onConfirm={async () => {
                  await api.del(`/admin/users/${encodeURIComponent(u.username)}`);
                  setRows(rows.filter((x) => x.id !== u.id));
                  router.refresh();
                }}
              />
            </div>
          </li>
        ))}
      </ul>
      <Pager page={initial.page} total={initial.total} limit={initial.limit} />
    </>
  );
}
