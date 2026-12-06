import { Avatar } from '@heroui/react';
import NextLink from 'next/link';

interface Props {
  user: { username: string; avatarUrl?: string | null; fullName?: string } | null | undefined;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
  link?: boolean;
  /** Pixel size override for compact lists (renders a plain img) */
  px?: number;
}

/** User / organization avatar with initials fallback; links to the profile by default */
export function UserAvatar({ user, size = 'sm', className, link = true, px }: Props) {
  if (!user) return null;
  const initials = (user.fullName || user.username).slice(0, 2).toUpperCase();
  const avatar = px ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={user.avatarUrl || `/api/v1/avatars/${encodeURIComponent(user.username)}`} alt={user.username} width={px} height={px} className={`inline-block shrink-0 rounded-full bg-default object-cover ${className ?? ''}`} style={{ width: px, height: px }} />
  ) : (
    <Avatar size={size} className={className}>
      <Avatar.Image src={user.avatarUrl || `/api/v1/avatars/${encodeURIComponent(user.username)}`} alt={user.username} className="object-cover" />
      <Avatar.Fallback>{initials}</Avatar.Fallback>
    </Avatar>
  );
  if (!link) return avatar;
  return (
    <NextLink href={`/${user.username}`} aria-label={user.username} className="inline-flex shrink-0">
      {avatar}
    </NextLink>
  );
}
