'use client';

import { Badge, Button, Dropdown, Label, Separator, Tooltip } from '@heroui/react';
import { ArrowRightFromSquare, Bell, BookOpen, Code, CodePullRequest, Gear, Magnifier, Moon, Person, Persons, Plus, ShieldCheck, Star, Sun, Display, CloudArrowUpIn } from '@gravity-ui/icons';
import NextLink from 'next/link';
import { useRouter, usePathname } from 'next/navigation';
import { useTheme } from 'next-themes';
import { useTranslations } from 'next-intl';
import { useEffect, useState, type FormEvent } from 'react';
import { api } from '@/lib/api';
import { useSession } from './session';
import { UserAvatar } from '@/components/ui/user-avatar';

function Logo({ appName }: { appName: string }) {
  return (
    <NextLink href="/" className="flex items-center gap-2 font-semibold tracking-tight" aria-label={appName}>
      <svg viewBox="0 0 64 64" className="size-7" aria-hidden>
        <defs>
          <linearGradient id="lg-logo" x1="0" x2="1" y1="0" y2="1">
            <stop offset="0" stopColor="var(--accent)" stopOpacity="0.75" />
            <stop offset="1" stopColor="var(--accent)" />
          </linearGradient>
        </defs>
        <rect width="64" height="64" rx="16" fill="url(#lg-logo)" />
        <path d="M22 18v28M22 30c0-6 4-8 10-8h4m6 0a5 5 0 1 1-10 0 5 5 0 0 1 10 0ZM27 46a5 5 0 1 1-10 0 5 5 0 0 1 10 0Z" fill="none" stroke="#fff" strokeWidth="4" strokeLinecap="round" />
      </svg>
      <span className="hidden sm:inline">{appName}</span>
    </NextLink>
  );
}

/** Live unread counter: Server-Sent Events from /notifications/stream */
function useUnreadStream(enabled: boolean, setUnread: (n: number) => void) {
  useEffect(() => {
    if (!enabled) return;
    let es: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    const connect = () => {
      es = new EventSource('/api/v1/notifications/stream');
      es.addEventListener('unread', (e) => {
        try {
          setUnread((JSON.parse((e as MessageEvent<string>).data) as { unread: number }).unread);
        } catch {
          /* malformed event, ignore */
        }
      });
      es.onerror = () => {
        es?.close();
        retry = setTimeout(connect, 10_000);
      };
    };
    connect();
    return () => {
      es?.close();
      if (retry) clearTimeout(retry);
    };
  }, [enabled, setUnread]);
}

export function ThemeMenu() {
  const t = useTranslations('nav');
  const { theme, setTheme, resolvedTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const Icon = !mounted ? Display : theme === 'system' ? Display : resolvedTheme === 'dark' ? Moon : Sun;
  return (
    <Dropdown>
      <Button isIconOnly variant="ghost" size="sm" aria-label={t('theme')} data-testid="theme-toggle">
        <Icon className="size-4" />
      </Button>
      <Dropdown.Popover placement="bottom end">
        <Dropdown.Menu aria-label={t('theme')} selectionMode="single" selectedKeys={mounted && theme ? [theme] : []} onAction={(k) => setTheme(String(k))}>
          <Dropdown.Item id="light" textValue={t('themeLight')} data-testid="theme-light">
            <Sun className="size-4" />
            <Label>{t('themeLight')}</Label>
            <Dropdown.ItemIndicator />
          </Dropdown.Item>
          <Dropdown.Item id="dark" textValue={t('themeDark')} data-testid="theme-dark">
            <Moon className="size-4" />
            <Label>{t('themeDark')}</Label>
            <Dropdown.ItemIndicator />
          </Dropdown.Item>
          <Dropdown.Item id="system" textValue={t('themeSystem')}>
            <Display className="size-4" />
            <Label>{t('themeSystem')}</Label>
            <Dropdown.ItemIndicator />
          </Dropdown.Item>
        </Dropdown.Menu>
      </Dropdown.Popover>
    </Dropdown>
  );
}

export function Header() {
  const t = useTranslations('nav');
  const tc = useTranslations('common');
  const { meta, user, unread, setUnread } = useSession();
  const router = useRouter();
  const pathname = usePathname();
  const [q, setQ] = useState('');
  useUnreadStream(Boolean(user), setUnread);

  const onSearch = (e: FormEvent) => {
    e.preventDefault();
    const term = q.trim();
    if (term) router.push(`/search?q=${encodeURIComponent(term)}`);
  };

  const signOut = async () => {
    await api.post('/auth/logout');
    router.push('/login');
    router.refresh();
  };

  return (
    <header className="sticky top-0 z-40 border-b border-separator bg-background/80 backdrop-blur-xl">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:rounded-lg focus:bg-surface focus:px-3 focus:py-2">
        {t('skipToContent')}
      </a>
      <div className="mx-auto flex h-14 max-w-[1400px] items-center gap-3 px-4">
        <Logo appName={meta.appName} />
        <nav className="ml-2 hidden items-center gap-1 md:flex" aria-label={tc('mainNav')}>
          {user ? (
            <>
              <NextLink href="/pulls" className={`rounded-lg px-3 py-1.5 text-sm hover:bg-default ${pathname === '/pulls' ? 'font-semibold' : 'text-muted'}`}>
                {t('pulls')}
              </NextLink>
              <NextLink href="/issues" className={`rounded-lg px-3 py-1.5 text-sm hover:bg-default ${pathname === '/issues' ? 'font-semibold' : 'text-muted'}`}>
                {t('issues')}
              </NextLink>
            </>
          ) : null}
          <NextLink href="/explore" className={`rounded-lg px-3 py-1.5 text-sm hover:bg-default ${pathname.startsWith('/explore') ? 'font-semibold' : 'text-muted'}`}>
            {t('explore')}
          </NextLink>
        </nav>
        <form onSubmit={onSearch} className="ml-auto flex max-w-sm flex-1 items-center" role="search">
          <label className="relative w-full">
            <span className="sr-only">{tc('search')}</span>
            <Magnifier className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={tc('searchPlaceholder')}
              className="h-9 w-full rounded-xl border border-separator bg-surface pl-9 pr-3 text-sm outline-none transition focus:border-accent focus:ring-2 focus:ring-accent/25"
              data-testid="global-search"
            />
          </label>
        </form>
        <div className="flex items-center gap-1">
          <ThemeMenu />
          {user ? (
            <>
              <Dropdown>
                <Button isIconOnly variant="ghost" size="sm" aria-label={t('createMenu')} data-testid="create-menu">
                  <Plus className="size-4" />
                </Button>
                <Dropdown.Popover placement="bottom end">
                  <Dropdown.Menu aria-label={t('createMenu')} onAction={(k) => router.push(String(k))}>
                    <Dropdown.Item id="/new" textValue={t('newRepository')}>
                      <BookOpen className="size-4" />
                      <Label>{t('newRepository')}</Label>
                    </Dropdown.Item>
                    <Dropdown.Item id="/new/migrate" textValue={t('migrateRepository')}>
                      <CloudArrowUpIn className="size-4" />
                      <Label>{t('migrateRepository')}</Label>
                    </Dropdown.Item>
                    <Dropdown.Item id="/orgs/new" textValue={t('newOrganization')}>
                      <Persons className="size-4" />
                      <Label>{t('newOrganization')}</Label>
                    </Dropdown.Item>
                  </Dropdown.Menu>
                </Dropdown.Popover>
              </Dropdown>
              <Tooltip delay={400}>
                <NextLink href="/notifications" aria-label={t('notifications')} className="relative inline-flex size-8 items-center justify-center rounded-xl hover:bg-default" data-testid="notifications-link">
                  {unread > 0 ? (
                    <Badge.Anchor>
                      <Bell className="size-4" />
                      <Badge color="accent" size="sm" data-testid="unread-badge">
                        {unread > 99 ? '99+' : unread}
                      </Badge>
                    </Badge.Anchor>
                  ) : (
                    <Bell className="size-4" />
                  )}
                </NextLink>
                <Tooltip.Content>{t('notifications')}</Tooltip.Content>
              </Tooltip>
              <Dropdown>
                <Button variant="ghost" size="sm" className="px-1" aria-label={user.username} data-testid="user-menu">
                  <UserAvatar user={user} link={false} px={26} />
                </Button>
                <Dropdown.Popover placement="bottom end" className="min-w-56">
                  <div className="px-3 py-2 text-sm">
                    <div className="font-semibold">{user.fullName || user.username}</div>
                    <div className="text-muted">@{user.username}</div>
                  </div>
                  <Separator />
                  <Dropdown.Menu
                    aria-label={t('profile')}
                    onAction={(k) => {
                      if (k === 'signout') void signOut();
                      else router.push(String(k));
                    }}
                  >
                    <Dropdown.Item id={`/${user.username}`} textValue={t('profile')}>
                      <Person className="size-4" />
                      <Label>{t('profile')}</Label>
                    </Dropdown.Item>
                    <Dropdown.Item id={`/${user.username}?tab=repositories`} textValue={t('yourRepositories')}>
                      <Code className="size-4" />
                      <Label>{t('yourRepositories')}</Label>
                    </Dropdown.Item>
                    <Dropdown.Item id={`/${user.username}?tab=stars`} textValue={t('yourStars')}>
                      <Star className="size-4" />
                      <Label>{t('yourStars')}</Label>
                    </Dropdown.Item>
                    <Dropdown.Item id="/pulls" textValue={t('pulls')}>
                      <CodePullRequest className="size-4" />
                      <Label>{t('pulls')}</Label>
                    </Dropdown.Item>
                    <Dropdown.Item id="/settings" textValue={t('settings')}>
                      <Gear className="size-4" />
                      <Label>{t('settings')}</Label>
                    </Dropdown.Item>
                    {user.isAdmin ? (
                      <Dropdown.Item id="/admin" textValue={t('admin')}>
                        <ShieldCheck className="size-4" />
                        <Label>{t('admin')}</Label>
                      </Dropdown.Item>
                    ) : null}
                    <Dropdown.Item id="signout" textValue={t('signOut')} variant="danger">
                      <ArrowRightFromSquare className="size-4" />
                      <Label>{t('signOut')}</Label>
                    </Dropdown.Item>
                  </Dropdown.Menu>
                </Dropdown.Popover>
              </Dropdown>
            </>
          ) : (
            <>
              <NextLink href={`/login?next=${encodeURIComponent(pathname)}`} className="button button--ghost button--sm">
                {t('signIn')}
              </NextLink>
              {meta.allowRegistration ? (
                <NextLink href="/register" className="button button--primary button--sm">
                  {t('signUp')}
                </NextLink>
              ) : null}
            </>
          )}
        </div>
      </div>
      {meta.siteNotice ? <div className="border-t border-separator bg-warning/10 px-4 py-1.5 text-center text-sm">{meta.siteNotice}</div> : null}
    </header>
  );
}

export function Footer() {
  const { meta } = useSession();
  const t = useTranslations('nav');
  return (
    <footer className="mt-16 border-t border-separator">
      <div className="mx-auto flex max-w-[1400px] flex-wrap items-center justify-between gap-3 px-4 py-6 text-xs text-muted">
        <div>
          {meta.appName} · v{meta.version}
          {meta.ui.customFooter ? <span className="ml-2">{meta.ui.customFooter}</span> : null}
        </div>
        <div className="flex gap-4">
          <a href="/api/docs" className="hover:text-foreground">
            {t('apiDocs')}
          </a>
          <NextLink href="/explore" className="hover:text-foreground">
            {t('explore')}
          </NextLink>
        </div>
      </div>
    </footer>
  );
}
