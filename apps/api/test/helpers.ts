import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pino from 'pino';
import type { User } from '@lightgit/db';
import { configSchema, type AppConfig, type ResolvedPaths } from '@lightgit/config';
import type { TokenScope } from '@lightgit/shared';
import { createCryptoContext, type AppContext } from '../src/context.js';
import { createEventBus } from '../src/events/bus.js';
import { AuditService } from '../src/services/audit.js';
import { MailerService, type TransportFactory } from '../src/services/mailer.js';
import { NotificationService } from '../src/services/notifications.js';
import { PermissionService } from '../src/services/permissions.js';
import type { ServiceRegistry } from '../src/services/registry.js';
import { defaultSettings } from '../src/services/settings.js';

export function makeUserRecord(overrides: Partial<User> = {}): User {
  const now = new Date('2026-01-01T00:00:00.000Z');
  const username = overrides.username ?? 'alice';
  return {
    id: overrides.id ?? `user_${username}`,
    type: 'user',
    username,
    usernameLower: username.toLowerCase(),
    email: `${username}@example.com`,
    emailLower: `${username}@example.com`,
    fullName: username,
    avatarUrl: '',
    bio: '',
    website: '',
    location: '',
    company: '',
    passwordHash: null,
    mustChangePwd: false,
    twoFactorEnabled: false,
    totpSecretEnc: null,
    totpActivatedAt: null,
    isAdmin: false,
    isActive: true,
    isRestricted: false,
    emailVerified: true,
    emailNotifications: true,
    visibility: 'public',
    orgDefaultRepoPerm: 'read',
    orgMembersVisible: true,
    numRepos: 0,
    numStars: 0,
    numFollowers: 0,
    numFollowing: 0,
    storageUsed: BigInt(0),
    lastLoginAt: null,
    lastActiveAt: null,
    lockedUntil: null,
    failedLogins: 0,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    ...overrides,
  };
}

export interface MemoryDb {
  users: Map<string, User>;
  orgMembers: Array<{ orgId: string; userId: string; role: string }>;
  systemSettings: Map<string, { key: string; valueJson: string }>;
  notifications: Array<{
    id: string;
    userId: string;
    repoId: string;
    issueId: string | null;
    actionRunId: string | null;
    kind: string;
    title: string;
    url: string;
    actorId: string | null;
    status: string;
  }>;
  repos: Map<string, { id: string; ownerName: string; name: string }>;
  auditLogs: Array<Record<string, unknown>>;
}

function selectFields<T extends Record<string, unknown>>(obj: T, select?: Record<string, boolean>): Partial<T> {
  if (!select) return { ...obj };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(select)) {
    if (v) out[k] = obj[k];
  }
  return out as Partial<T>;
}

export function createTestContext(options?: {
  configOverrides?: Partial<AppConfig>;
  transportFactory?: TransportFactory;
  tokens?: Record<string, { userId: string; scopes: TokenScope[] }>;
}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'lightgit-test-'));
  const baseConfig = configSchema.parse({});
  const config: AppConfig = {
    ...baseConfig,
    ...options?.configOverrides,
    security: {
      ...baseConfig.security,
      ...options?.configOverrides?.security,
      rate_limit: {
        ...baseConfig.security.rate_limit,
        enabled: false,
        ...options?.configOverrides?.security?.rate_limit,
      },
    },
    mailer: {
      ...baseConfig.mailer,
      ...options?.configOverrides?.mailer,
    },
  };

  const paths: ResolvedPaths = {
    root,
    data: path.join(root, 'data'),
    repos: path.join(root, 'repos'),
    wikis: path.join(root, 'wikis'),
    attachments: path.join(root, 'attachments'),
    packages: path.join(root, 'packages'),
    avatars: path.join(root, 'avatars'),
    temp: path.join(root, 'tmp'),
    lfs: path.join(root, 'lfs'),
    sshKeys: path.join(root, 'ssh'),
    actionLogs: path.join(root, 'actionLogs'),
    actionArtifacts: path.join(root, 'actionArtifacts'),
  };

  const db: MemoryDb = {
    users: new Map(),
    orgMembers: [],
    systemSettings: new Map(),
    notifications: [],
    repos: new Map(),
    auditLogs: [],
  };

  const prisma = {
    $disconnect: async () => undefined,
    user: {
      findUnique: async ({ where, select }: { where: { id?: string; usernameLower?: string }; select?: Record<string, boolean> }) => {
        let found: User | undefined;
        if (where.id) found = db.users.get(where.id);
        else if (where.usernameLower) {
          for (const u of db.users.values()) {
            if (u.usernameLower === where.usernameLower) {
              found = u;
              break;
            }
          }
        }
        if (!found) return null;
        return select ? selectFields(found as unknown as Record<string, unknown>, select) : { ...found };
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<User> }) => {
        const cur = db.users.get(where.id);
        if (!cur) throw new Error(`User not found: ${where.id}`);
        const updated = { ...cur, ...data, updatedAt: new Date() };
        db.users.set(where.id, updated);
        return { ...updated };
      },
    },
    orgMember: {
      findUnique: async ({ where }: { where: { orgId_userId: { orgId: string; userId: string } } }) => {
        const m = db.orgMembers.find(
          (x) => x.orgId === where.orgId_userId.orgId && x.userId === where.orgId_userId.userId,
        );
        return m ? { ...m } : null;
      },
    },
    systemSetting: {
      findUnique: async ({ where }: { where: { key: string } }) => db.systemSettings.get(where.key) ?? null,
      upsert: async ({ where, create, update }: { where: { key: string }; create: { key: string; valueJson: string }; update: { valueJson: string } }) => {
        const existing = db.systemSettings.get(where.key);
        const row = existing ? { key: where.key, valueJson: update.valueJson } : create;
        db.systemSettings.set(where.key, row);
        return row;
      },
    },
    notification: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        return (
          db.notifications.find(
            (n) =>
              n.userId === where.userId &&
              n.repoId === where.repoId &&
              (where.issueId ? n.issueId === where.issueId : where.actionRunId ? n.actionRunId === where.actionRunId : n.kind === where.kind && n.url === where.url),
          ) ?? null
        );
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const n = {
          id: `notif_${db.notifications.length + 1}`,
          userId: String(data.userId),
          repoId: String(data.repoId),
          issueId: (data.issueId as string | null) ?? null,
          actionRunId: (data.actionRunId as string | null) ?? null,
          kind: String(data.kind),
          title: String(data.title),
          url: String(data.url),
          actorId: (data.actorId as string | null) ?? null,
          status: 'unread',
        };
        db.notifications.push(n);
        return n;
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const idx = db.notifications.findIndex((n) => n.id === where.id);
        if (idx < 0) throw new Error('Notification not found');
        const updated = { ...db.notifications[idx]!, ...data };
        db.notifications[idx] = updated;
        return updated;
      },
    },
    repository: {
      findUnique: async ({ where, select }: { where: { id: string }; select?: Record<string, boolean> }) => {
        const r = db.repos.get(where.id);
        if (!r) return null;
        return select ? selectFields(r, select) : { ...r };
      },
    },
    auditLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        db.auditLogs.push(data);
        return data;
      },
    },
  };

  const logger = pino({ level: 'silent' });
  const tokens = options?.tokens ?? {};

  const ctx: AppContext = {
    config,
    paths,
    configPath: path.join(root, 'config.toml'),
    db: {
      type: 'sqlite',
      url: 'file:test',
      displayUrl: 'sqlite',
      sqlite: null,
      logQueries: false,
      autoMigrate: false,
      poolSize: 1,
      connectTimeoutMs: 5000,
      databaseName: 'lightgit',
    },
    dbSource: 'file',
    prisma: prisma as unknown as AppContext['prisma'],
    logger,
    events: createEventBus(logger),
    settings: defaultSettings(config),
    startedAt: new Date(),
    services: {} as ServiceRegistry,
    ...createCryptoContext('test-master-secret-at-least-32-chars-long'),
  };

  ctx.services.audit = new AuditService(ctx);
  ctx.services.perms = new PermissionService(ctx);
  ctx.services.notifications = new NotificationService(ctx);
  ctx.services.mailer = new MailerService(ctx, options?.transportFactory);
  ctx.services.setup = { isRequired: false } as AppContext['services']['setup'];
  ctx.services.auth = {
    resolveAccessToken: async (token: string) => {
      const entry = tokens[token];
      if (!entry) return null;
      const user = db.users.get(entry.userId);
      if (!user) return null;
      return {
        user,
        subject: { kind: 'token' as const, userId: user.id, isAdmin: user.isAdmin, tokenId: `tok_${token}`, scopes: entry.scopes },
      };
    },
    resolveBasicAuth: async () => null,
  } as unknown as AppContext['services']['auth'];

  return {
    ctx,
    db,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
