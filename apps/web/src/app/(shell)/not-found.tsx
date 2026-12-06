import { getTranslations } from 'next-intl/server';
import NextLink from 'next/link';
import { Empty } from '@/components/ui/empty';
import { CircleQuestion } from '@gravity-ui/icons';

export default async function NotFound() {
  const t = await getTranslations('common');
  return (
    <div className="mx-auto max-w-2xl px-4 py-20" data-testid="not-found">
      <Empty icon={<CircleQuestion />} title={t('notFound')} description={t('notFoundHint')}>
        <NextLink href="/" className="button button--primary button--sm">
          {t('goHome')}
        </NextLink>
      </Empty>
    </div>
  );
}
