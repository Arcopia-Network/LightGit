'use client';

import { Button, toast } from '@heroui/react';
import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { api, errorMessage } from '@/lib/api';
import { UserAvatar } from '@/components/ui/user-avatar';
import { Section } from './section';

const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const ALLOWED_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

interface AvatarTarget {
  username: string;
  avatarUrl?: string | null;
  fullName?: string;
}

export function AvatarManager({
  target,
  uploadUrl,
  deleteUrl,
  title,
}: {
  target: AvatarTarget;
  uploadUrl: string;
  deleteUrl: string;
  title: string;
}) {
  const t = useTranslations('settings');
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const [avatarUrl, setAvatarUrl] = useState(target.avatarUrl ?? null);
  const [pending, setPending] = useState<'upload' | 'delete' | null>(null);

  useEffect(() => {
    setAvatarUrl(target.avatarUrl ?? null);
  }, [target.avatarUrl]);

  const onFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    if (file.size > MAX_AVATAR_BYTES) {
      toast.danger(t('avatarTooLarge'));
      return;
    }
    if (file.type && !ALLOWED_TYPES.has(file.type)) {
      toast.danger(t('avatarInvalidType'));
      return;
    }

    const body = new FormData();
    body.append('file', file);
    setPending('upload');
    try {
      const updated = await api.post<{ avatarUrl: string }>(uploadUrl, body);
      setAvatarUrl(updated.avatarUrl);
      toast.success(t('avatarUpdated'));
      router.refresh();
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(null);
    }
  };

  const reset = async () => {
    setPending('delete');
    try {
      const updated = await api.del<{ avatarUrl: string }>(deleteUrl);
      setAvatarUrl(updated.avatarUrl);
      toast.success(t('avatarRemoved'));
      router.refresh();
    } catch (err) {
      toast.danger(errorMessage(err));
    } finally {
      setPending(null);
    }
  };

  return (
    <Section title={title}>
      <div className="flex flex-wrap items-center gap-5">
        <UserAvatar user={{ ...target, avatarUrl }} px={80} link={false} className="ring-2 ring-separator" />
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={inputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              onChange={(e) => void onFileChange(e)}
              className="hidden"
              data-testid="avatar-file-input"
            />
            <Button
              size="sm"
              variant="secondary"
              isPending={pending === 'upload'}
              isDisabled={pending !== null}
              onPress={() => inputRef.current?.click()}
              data-testid="upload-avatar"
            >
              {t('uploadAvatar')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              isPending={pending === 'delete'}
              isDisabled={pending !== null}
              onPress={() => void reset()}
              data-testid="reset-avatar"
            >
              {t('resetAvatar')}
            </Button>
          </div>
          <p className="text-xs text-muted">{t('avatarHelp')}</p>
        </div>
      </div>
    </Section>
  );
}
