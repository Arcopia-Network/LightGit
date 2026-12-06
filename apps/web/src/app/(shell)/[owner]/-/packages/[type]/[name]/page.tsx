import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { ApiError } from '@/lib/api';
import { serverApi, getMe } from '@/lib/server';
import type { PackageSummary } from '@/lib/types';
import { PackageDetail, type PackageDetailData } from '@/components/packages/package-detail';

type Params = Promise<{ owner: string; type: string; name: string }>;

async function load(owner: string, type: string, name: string) {
  try {
    return await (await serverApi()).get<PackageSummary & PackageDetailData>(`/packages/${encodeURIComponent(owner)}/${encodeURIComponent(type)}/${encodeURIComponent(decodeURIComponent(name))}`);
  } catch (err) {
    if (err instanceof ApiError && (err.status === 404 || err.status === 400)) notFound();
    throw err;
  }
}

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { owner, type, name } = await params;
  const p = await load(owner, type, name);
  return { title: `${p.name} · ${type} · ${owner}` };
}

export default async function PackagePage({ params }: { params: Params }) {
  const { owner, type, name } = await params;
  const [pkg, me] = await Promise.all([load(owner, type, name), getMe()]);
  const canDelete = Boolean(me && (me.user.isAdmin || me.user.username === owner || me.orgs.some((o) => o.username === owner && (o.role === 'owner' || o.role === 'admin'))));
  return (
    <div className="mx-auto w-full max-w-[1100px] px-4 py-8">
      <PackageDetail owner={owner} pkg={pkg} canDelete={canDelete} />
    </div>
  );
}
