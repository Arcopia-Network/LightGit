'use client';

import { Chip, Popover } from '@heroui/react';
import { useTranslations } from 'next-intl';
import type { Signature } from '@/lib/types';

/** Verified / Unverified badge for signed commits (GPG or SSH signatures) */
export function SignatureBadge({ signature }: { signature: Signature | null }) {
  const t = useTranslations('commits');
  if (!signature || signature.state === 'unsigned') return null;
  const verified = signature.state === 'verified';
  return (
    <Popover>
      <button type="button" className="inline-flex" data-testid="signature-badge" data-state={signature.state}>
        <Chip size="sm" variant="soft" color={verified ? 'success' : 'warning'}>
          {verified ? t('verified') : t('unverified')}
        </Chip>
      </button>
      <Popover.Content className="max-w-xs">
        <Popover.Dialog aria-label={t('signatureState', { state: signature.state })}>
          <div className="flex flex-col gap-1 text-sm">
            <div className="font-semibold">{t('signatureState', { state: signature.state })}</div>
            {signature.signerEmail ? <div className="text-muted">{t('signedBy', { signer: signature.signer?.username ?? signature.signerEmail })}</div> : null}
            {signature.signerKeyId ? <div className="font-mono text-xs text-muted">{signature.signerKeyId}</div> : null}
            {signature.reason ? <div className="text-xs text-muted">{signature.reason}</div> : null}
          </div>
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}
