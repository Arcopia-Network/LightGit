'use client';

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { api } from '@/lib/api';
import type { Me, Meta } from '@/lib/types';

interface SessionValue {
  meta: Meta;
  me: Me | null;
  user: Me['user'] | null;
  unread: number;
  setUnread: (n: number) => void;
  refresh: () => Promise<void>;
}

const SessionContext = createContext<SessionValue | null>(null);

/** Site metadata + signed-in user, loaded on the server and shared with client components */
export function SessionProvider({ meta, me: initial, children }: { meta: Meta; me: Me | null; children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(initial);
  const [unread, setUnread] = useState(initial?.unreadNotifications ?? 0);
  const refresh = useCallback(async () => {
    try {
      const next = await api.get<Me>('/auth/me');
      setMe(next);
      setUnread(next.unreadNotifications);
    } catch {
      setMe(null);
    }
  }, []);
  const value = useMemo(() => ({ meta, me, user: me?.user ?? null, unread, setUnread, refresh }), [meta, me, unread, refresh]);
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession must be used inside SessionProvider');
  return ctx;
}
