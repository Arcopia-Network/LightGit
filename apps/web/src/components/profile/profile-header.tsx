import NextLink from 'next/link';
import { getTranslations } from 'next-intl/server';
import { PersonWorker, Link as LinkIcon, MapPin, Persons, Calendar } from '@gravity-ui/icons';
import type { Profile } from '@/lib/types';
import { UserAvatar } from '@/components/ui/user-avatar';
import { FollowButton } from './follow-button';

/** Name, avatar, bio and statistics for a user or organization profile */
export async function ProfileHeader({ profile, canEdit }: { profile: Profile; canEdit: boolean }) {
  const t = await getTranslations('user');
  const tc = await getTranslations('common');
  const joined = new Date(profile.createdAt).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  return (
    <header className="flex flex-col gap-4 sm:flex-row sm:items-start">
      <UserAvatar user={profile} px={96} link={false} className="ring-4 ring-surface" />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h1 className="text-2xl font-semibold" data-testid="profile-name">
            {profile.fullName || profile.username}
          </h1>
          <span className="text-lg text-muted">{profile.username}</span>
          {profile.type === 'org' ? <span className="rounded-full bg-default px-2 py-0.5 text-xs">{tc('org')}</span> : null}
          {profile.isAdmin ? <span className="rounded-full bg-accent/10 px-2 py-0.5 text-xs text-accent">{tc('administrator')}</span> : null}
        </div>
        {profile.bio ? <p className="max-w-prose text-sm" data-testid="profile-bio">{profile.bio}</p> : <p className="text-sm italic text-muted">{t('noBio')}</p>}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted">
          {profile.company ? (
            <span className="flex items-center gap-1">
              <PersonWorker className="size-4" />
              {profile.company}
            </span>
          ) : null}
          {profile.location ? (
            <span className="flex items-center gap-1">
              <MapPin className="size-4" />
              {profile.location}
            </span>
          ) : null}
          {profile.website ? (
            <a href={profile.website} rel="nofollow noreferrer noopener" target="_blank" className="flex items-center gap-1 hover:text-accent">
              <LinkIcon className="size-4" />
              {profile.website.replace(/^https?:\/\//, '')}
            </a>
          ) : null}
          {profile.type === 'org' && profile.numMembers !== undefined ? (
            <span className="flex items-center gap-1">
              <Persons className="size-4" />
              {t('membersCount', { count: profile.numMembers })}
            </span>
          ) : null}
          <span className="flex items-center gap-1">
            <Calendar className="size-4" />
            {t('joined', { date: joined })}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-4 text-sm">
          <NextLink href={`/${profile.username}?tab=repositories`} className="hover:text-accent">
            <strong>{profile.numRepos}</strong> {tc('tabRepositories')}
          </NextLink>
          {profile.type === 'user' ? (
            <>
              <NextLink href={`/${profile.username}?tab=followers`} className="hover:text-accent">
                <strong>{profile.numFollowers}</strong> {t('followers', { count: profile.numFollowers })}
              </NextLink>
              <NextLink href={`/${profile.username}?tab=following`} className="hover:text-accent">
                <strong>{profile.numFollowing}</strong>
                {' '}
                {tc('following')}
              </NextLink>
            </>
          ) : null}
          {canEdit ? (
            <NextLink href="/settings" className="button button--secondary button--sm">
              {tc('editProfile')}
            </NextLink>
          ) : profile.type === 'user' ? (
            <FollowButton username={profile.username} following={profile.isFollowing} />
          ) : null}
        </div>
      </div>
    </header>
  );
}
