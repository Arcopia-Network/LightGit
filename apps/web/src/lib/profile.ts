import 'server-only';
import type { Profile } from '@/lib/types';
import { serverApi } from '@/lib/server';

/** Public profile of a user or an organization (404 when not visible) */
export async function loadProfile(username: string): Promise<Profile> {
  return (await serverApi()).get<Profile>(`/users/${encodeURIComponent(username)}`);
}
