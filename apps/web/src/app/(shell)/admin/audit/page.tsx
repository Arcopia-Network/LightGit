import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { serverApi } from '@/lib/server';
import { AuditTable, type AuditRow } from '@/components/admin/audit-table';

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations('admin'))('auditLog') };
}

export default async function AdminAuditPage({ searchParams }: { searchParams: Promise<{ action?: string; actor?: string; result?: string; page?: string }> }) {
  const sp = await searchParams;
  const page = Math.max(1, Number(sp.page ?? 1) || 1);
  const list = await (await serverApi()).page<AuditRow>('/admin/audit-logs', { action: sp.action, actor: sp.actor, result: sp.result, page, limit: 50 });
  return <AuditTable initial={list} />;
}
