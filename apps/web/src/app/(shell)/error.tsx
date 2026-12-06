'use client';

import { Button } from '@heroui/react';
import { TriangleExclamation } from '@gravity-ui/icons';
import { useTranslations } from 'next-intl';
import { useEffect } from 'react';
import { Empty } from '@/components/ui/empty';

export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const t = useTranslations('common');
  useEffect(() => {
    console.error(error);
  }, [error]);
  return (
    <div className="mx-auto max-w-2xl px-4 py-20" data-testid="error-boundary">
      <Empty icon={<TriangleExclamation />} title={t('error')} description={<>{error.message}{error.digest ? <div className="mt-1 font-mono text-xs">{t('requestId', { id: error.digest })}</div> : null}</>}>
        <Button size="sm" onPress={reset}>
          {t('retry')}
        </Button>
      </Empty>
    </div>
  );
}
