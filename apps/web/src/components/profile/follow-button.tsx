'use client';

import { Button, toast } from '@heroui/react';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { api, errorMessage } from '@/lib/api';

/** Follow / unfollow a user; the server rejects following yourself */
export function FollowButton({ username, following }: { username: string; following: boolean }) {
  const t = useTranslations('user');
  const [on, setOn] = useState(following);
  const [pending, setPending] = useState(false);
  return (
    <Button
      size="sm"
      variant={on ? 'secondary' : 'primary'}
      isPending={pending}
      data-testid="follow-button"
      data-following={on ? '1' : '0'}
      onPress={async () => {
        setPending(true);
        try {
          if (on) await api.del(`/users/${encodeURIComponent(username)}/follow`);
          else await api.put(`/users/${encodeURIComponent(username)}/follow`);
          // Keep the label in sync with the action; follower counts refresh on the next visit
          setOn(!on);
        } catch (err) {
          toast.danger(errorMessage(err));
        } finally {
          setPending(false);
        }
      }}
    >
      {on ? t('unfollow') : t('follow')}
    </Button>
  );
}
