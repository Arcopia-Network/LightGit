import { z } from 'zod';
import {
  ISSUE_STATES,
  MERGE_STYLES,
  ORG_ROLES,
  PACKAGE_TYPES,
  PERMISSION_LEVELS,
  REACTIONS,
  REPO_UNITS,
  REPO_VISIBILITIES,
  TOKEN_SCOPES,
  VISIBILITIES,
  WEBHOOK_EVENTS,
} from './enums.js';
import { NAME_PATTERN } from './validation.js';

/* ---------------------------- Common ---------------------------- */

export const nameSchema = z
  .string()
  .min(1)
  .max(99)
  .regex(NAME_PATTERN, 'May only contain letters, digits, dots, underscores, and hyphens, and must start with a letter or digit');

export const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

export const sortSchema = z.object({
  sort: z.string().optional(),
  order: z.enum(['asc', 'desc']).default('desc'),
});

export const errorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
    requestId: z.string().optional(),
  }),
});

export function pageResponse<T extends z.ZodTypeAny>(item: T) {
  return z.object({
    data: z.array(item),
    page: z.number().int(),
    limit: z.number().int(),
    total: z.number().int(),
  });
}

/* ------------------------------ Auth ----------------------------- */

export const registerSchema = z.object({
  username: nameSchema,
  email: z.string().email(),
  password: z.string().min(8).max(200),
  fullName: z.string().max(100).optional(),
});

export const loginSchema = z.object({
  /** Username or email */
  username: z.string().min(1).max(254),
  password: z.string().min(1).max(200),
  rememberMe: z.boolean().default(false),
});

export const twoFactorLoginSchema = z.object({
  challengeToken: z.string().min(10),
  code: z.string().min(6).max(20),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8).max(200),
});

export const enableTwoFactorSchema = z.object({
  code: z.string().min(6).max(10),
});

export const disableTwoFactorSchema = z.object({
  password: z.string().min(1),
  code: z.string().min(6).max(20).optional(),
});

/* ----------------------------- Users ---------------------------- */

export const userPublicSchema = z.object({
  id: z.string(),
  type: z.enum(['user', 'org']),
  username: z.string(),
  fullName: z.string(),
  avatarUrl: z.string(),
  bio: z.string(),
  website: z.string(),
  location: z.string(),
  company: z.string(),
  isAdmin: z.boolean(),
  visibility: z.enum(VISIBILITIES),
  numRepos: z.number().int(),
  numFollowers: z.number().int(),
  numFollowing: z.number().int(),
  createdAt: z.string(),
});

export const userPrivateSchema = userPublicSchema.extend({
  email: z.string().nullable(),
  emailVerified: z.boolean(),
  emailNotifications: z.boolean(),
  twoFactorEnabled: z.boolean(),
  isActive: z.boolean(),
  isRestricted: z.boolean(),
  lastLoginAt: z.string().nullable(),
});

export const updateProfileSchema = z.object({
  fullName: z.string().max(100).optional(),
  bio: z.string().max(500).optional(),
  website: z.string().max(255).optional(),
  location: z.string().max(100).optional(),
  company: z.string().max(100).optional(),
  visibility: z.enum(VISIBILITIES).optional(),
  emailNotifications: z.boolean().optional(),
});

/* ------------------------- Tokens & Keys ------------------------ */

export const createTokenSchema = z.object({
  name: z.string().min(1).max(100),
  scopes: z.array(z.enum(TOKEN_SCOPES)).min(1),
  /** Days until expiry; 0 means never expires */
  expiresInDays: z.number().int().min(0).max(3650).default(0),
});

export const tokenSchema = z.object({
  id: z.string(),
  name: z.string(),
  scopes: z.array(z.string()),
  tokenLast8: z.string(),
  expiresAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  createdAt: z.string(),
});

export const createSshKeySchema = z.object({
  title: z.string().min(1).max(100),
  content: z.string().min(20).max(16384),
});

export const sshKeySchema = z.object({
  id: z.string(),
  title: z.string(),
  fingerprint: z.string(),
  keyType: z.string(),
  bits: z.number().int(),
  lastUsedAt: z.string().nullable(),
  createdAt: z.string(),
});

export const createGpgKeySchema = z.object({
  publicKeyArmored: z.string().min(40).max(65536),
});

export const gpgKeySchema = z.object({
  id: z.string(),
  keyId: z.string(),
  fingerprint: z.string(),
  emails: z.array(z.string()),
  canSign: z.boolean(),
  expiresAt: z.string().nullable(),
  createdAt: z.string(),
});

export const createDeployKeySchema = z.object({
  title: z.string().min(1).max(100),
  content: z.string().min(20).max(16384),
  writable: z.boolean().default(false),
});

/* ------------------------- Organizations ------------------------ */

export const createOrgSchema = z.object({
  username: nameSchema,
  fullName: z.string().max(100).optional(),
  description: z.string().max(500).optional(),
  website: z.string().max(255).optional(),
  visibility: z.enum(VISIBILITIES).default('public'),
});

export const updateOrgSchema = z.object({
  fullName: z.string().max(100).optional(),
  bio: z.string().max(500).optional(),
  website: z.string().max(255).optional(),
  location: z.string().max(100).optional(),
  visibility: z.enum(VISIBILITIES).optional(),
  orgDefaultRepoPerm: z.enum(PERMISSION_LEVELS).optional(),
  orgMembersVisible: z.boolean().optional(),
});

export const createTeamSchema = z.object({
  name: z.string().min(1).max(60),
  description: z.string().max(255).default(''),
  permission: z.enum(['read', 'write', 'admin']).default('read'),
  includesAllRepos: z.boolean().default(false),
  canCreateOrgRepo: z.boolean().default(false),
  units: z.record(z.enum(REPO_UNITS), z.enum(PERMISSION_LEVELS)).optional(),
});

export const setOrgRoleSchema = z.object({ role: z.enum(ORG_ROLES) });

/* ------------------------- Repositories ------------------------- */

export const createRepoSchema = z.object({
  name: nameSchema,
  description: z.string().max(500).default(''),
  visibility: z.enum(REPO_VISIBILITIES).optional(),
  autoInit: z.boolean().default(false),
  gitignore: z.string().max(50).optional(),
  license: z.string().max(50).optional(),
  readme: z.boolean().default(true),
  defaultBranch: z.string().max(100).optional(),
  isTemplate: z.boolean().default(false),
});

export const updateRepoSchema = z.object({
  name: nameSchema.optional(),
  description: z.string().max(500).optional(),
  website: z.string().max(255).optional(),
  topics: z.array(z.string().max(35)).max(25).optional(),
  isPrivate: z.boolean().optional(),
  isTemplate: z.boolean().optional(),
  defaultBranch: z.string().max(255).optional(),
  enabledUnits: z.array(z.enum(REPO_UNITS)).optional(),
  allowMerge: z.boolean().optional(),
  allowSquash: z.boolean().optional(),
  allowRebase: z.boolean().optional(),
  deleteBranchOnMerge: z.boolean().optional(),
  allowForkPr: z.boolean().optional(),
});

export const repoSchema = z.object({
  id: z.string(),
  owner: userPublicSchema.pick({ id: true, username: true, avatarUrl: true, type: true }),
  name: z.string(),
  fullName: z.string(),
  description: z.string(),
  website: z.string(),
  topics: z.array(z.string()),
  isPrivate: z.boolean(),
  isArchived: z.boolean(),
  isTemplate: z.boolean(),
  isEmpty: z.boolean(),
  isFork: z.boolean(),
  isMirror: z.boolean(),
  defaultBranch: z.string(),
  enabledUnits: z.array(z.enum(REPO_UNITS)),
  sizeBytes: z.number(),
  numStars: z.number().int(),
  numForks: z.number().int(),
  numWatches: z.number().int(),
  numIssues: z.number().int(),
  numPulls: z.number().int(),
  cloneUrlHttp: z.string(),
  cloneUrlSsh: z.string(),
  permission: z.enum(PERMISSION_LEVELS).optional(),
  lastPushedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const transferRepoSchema = z.object({
  newOwner: nameSchema,
  teamIds: z.array(z.string()).optional(),
});

export const forkRepoSchema = z.object({
  owner: nameSchema.optional(),
  name: nameSchema.optional(),
});

export const migrateRepoSchema = z.object({
  cloneUrl: z.string().url(),
  owner: nameSchema.optional(),
  name: nameSchema,
  description: z.string().max(500).default(''),
  isPrivate: z.boolean().default(false),
  isMirror: z.boolean().default(false),
  mirrorInterval: z.string().max(20).optional(),
  authUsername: z.string().max(100).optional(),
  authPassword: z.string().max(500).optional(),
  syncWiki: z.boolean().default(false),
  syncLfs: z.boolean().default(false),
});

export const collaboratorSchema = z.object({
  permission: z.enum(['read', 'write', 'admin']),
});

export const branchProtectionSchema = z.object({
  pattern: z.string().min(1).max(255),
  blockForcePush: z.boolean().default(true),
  blockDeletion: z.boolean().default(true),
  requirePullRequest: z.boolean().default(false),
  requiredApprovals: z.number().int().min(0).max(20).default(0),
  dismissStaleApprovals: z.boolean().default(false),
  requireCodeOwnerReview: z.boolean().default(false),
  requiredStatusChecks: z.array(z.string().max(100)).default([]),
  requireUpToDate: z.boolean().default(false),
  requireSignedCommits: z.boolean().default(false),
  requireLinearHistory: z.boolean().default(false),
  pushWhitelistUserIds: z.array(z.string()).default([]),
  pushWhitelistTeamIds: z.array(z.string()).default([]),
  enforceForAdmins: z.boolean().default(false),
});

/* ------------------------- Code Browsing ------------------------ */

export const gitEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  type: z.enum(['file', 'dir', 'symlink', 'submodule']),
  mode: z.string(),
  sha: z.string(),
  size: z.number(),
  isLfs: z.boolean().default(false),
});

export const commitUserSchema = z.object({
  name: z.string(),
  email: z.string(),
  date: z.string(),
  user: userPublicSchema.pick({ id: true, username: true, avatarUrl: true }).nullable(),
});

export const commitSchema = z.object({
  sha: z.string(),
  shortSha: z.string(),
  message: z.string(),
  title: z.string(),
  body: z.string(),
  author: commitUserSchema,
  committer: commitUserSchema,
  parents: z.array(z.string()),
  signature: z
    .object({
      state: z.string(),
      signerKeyId: z.string(),
      signerEmail: z.string(),
      reason: z.string(),
    })
    .nullable(),
});

export const createFileSchema = z.object({
  content: z.string(),
  /** base64 or utf-8 */
  encoding: z.enum(['utf-8', 'base64']).default('utf-8'),
  message: z.string().min(1).max(2000),
  branch: z.string().max(255).optional(),
  newBranch: z.string().max(255).optional(),
  /** Required when updating a file; used for optimistic locking */
  sha: z.string().optional(),
});

export const deleteFileSchema = z.object({
  message: z.string().min(1).max(2000),
  branch: z.string().max(255).optional(),
  newBranch: z.string().max(255).optional(),
  sha: z.string().optional(),
});

export const createBranchSchema = z.object({
  name: z.string().min(1).max(255),
  /** Source branch or commit */
  from: z.string().max(255).optional(),
});

export const createTagSchema = z.object({
  name: z.string().min(1).max(255),
  target: z.string().max(255).optional(),
  message: z.string().max(2000).optional(),
});

/* ---------------------------- Issue ----------------------------- */

export const createIssueSchema = z.object({
  title: z.string().min(1).max(255),
  body: z.string().max(65536).default(''),
  assignees: z.array(nameSchema).max(10).default([]),
  labelIds: z.array(z.string()).max(50).default([]),
  milestoneId: z.string().nullish(),
});

export const updateIssueSchema = z.object({
  title: z.string().min(1).max(255).optional(),
  body: z.string().max(65536).optional(),
  state: z.enum(ISSUE_STATES).optional(),
  milestoneId: z.string().nullish(),
});

export const commentSchema = z.object({
  body: z.string().min(1).max(65536),
});

export const createLabelSchema = z.object({
  name: z.string().min(1).max(50),
  description: z.string().max(255).default(''),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#6366f1'),
  exclusive: z.boolean().default(false),
});

export const createMilestoneSchema = z.object({
  title: z.string().min(1).max(100),
  description: z.string().max(1000).default(''),
  dueDate: z.string().datetime().nullish(),
});

export const reactionSchema = z.object({ content: z.enum(REACTIONS) });

/* ------------------------ Pull Request -------------------------- */

export const createPullSchema = z.object({
  title: z.string().min(1).max(255),
  body: z.string().max(65536).default(''),
  /** May be in `owner:branch` form to point at a fork */
  head: z.string().min(1).max(255),
  base: z.string().min(1).max(255),
  isDraft: z.boolean().default(false),
  assignees: z.array(nameSchema).max(10).default([]),
  labelIds: z.array(z.string()).max(50).default([]),
  milestoneId: z.string().nullish(),
});

export const mergePullSchema = z.object({
  style: z.enum(MERGE_STYLES).optional(),
  title: z.string().max(255).optional(),
  message: z.string().max(65536).optional(),
  deleteBranch: z.boolean().default(false),
  /** Verify that head has not changed */
  headSha: z.string().optional(),
});

export const reviewCommentInputSchema = z.object({
  path: z.string().min(1).max(4096),
  side: z.enum(['LEFT', 'RIGHT']).default('RIGHT'),
  line: z.number().int().min(1),
  startLine: z.number().int().min(1).optional(),
  body: z.string().min(1).max(65536),
});

export const createReviewSchema = z.object({
  event: z.enum(['APPROVE', 'REQUEST_CHANGES', 'COMMENT', 'PENDING']).default('COMMENT'),
  body: z.string().max(65536).default(''),
  commitSha: z.string().optional(),
  comments: z.array(reviewCommentInputSchema).max(200).default([]),
});

/* ---------------------------- Release --------------------------- */

export const createReleaseSchema = z.object({
  tagName: z.string().min(1).max(255),
  target: z.string().max(255).optional(),
  title: z.string().max(255).default(''),
  body: z.string().max(65536).default(''),
  isDraft: z.boolean().default(false),
  isPrerelease: z.boolean().default(false),
});

/* ----------------------------- Wiki ----------------------------- */

export const wikiPageSchema = z.object({
  title: z.string().min(1).max(255),
  content: z.string().max(1024 * 1024),
  message: z.string().max(500).default(''),
});

/* --------------------------- Webhook ---------------------------- */

export const createWebhookSchema = z.object({
  url: z.string().url().max(2048),
  contentType: z.enum(['json', 'form']).default('json'),
  secret: z.string().max(255).default(''),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).default(['push']),
  branchFilter: z.string().max(255).default(''),
  isActive: z.boolean().default(true),
  kind: z.enum(['gitea', 'github', 'slack', 'discord', 'custom']).default('gitea'),
});

/* --------------------------- Actions ---------------------------- */

export const actionSecretSchema = z.object({
  name: z.string().regex(/^[A-Z_][A-Z0-9_]*$/i).max(100),
  value: z.string().max(65536),
});

export const dispatchWorkflowSchema = z.object({
  ref: z.string().max(255),
  inputs: z.record(z.string(), z.string()).default({}),
});

/* --------------------------- Packages ---------------------------- */

export const packageQuerySchema = z.object({
  type: z.enum(PACKAGE_TYPES).optional(),
  q: z.string().max(100).optional(),
});

/* ----------------------------- Admin ---------------------------- */

export const adminUpdateUserSchema = z.object({
  isAdmin: z.boolean().optional(),
  isActive: z.boolean().optional(),
  isRestricted: z.boolean().optional(),
  emailVerified: z.boolean().optional(),
  password: z.string().min(8).max(200).optional(),
  fullName: z.string().max(100).optional(),
  email: z.string().email().optional(),
});

export const mailerSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  host: z.string().max(255).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  secure: z.boolean().optional(),
  username: z.string().max(255).optional(),
  password: z.string().max(500).optional(),
  clearPassword: z.boolean().optional(),
  fromName: z.string().max(100).optional(),
  fromAddress: z.string().max(255).optional(),
  timeoutMs: z.number().int().min(1000).max(120_000).optional(),
});

export const adminSettingsSchema = z.object({
  allowRegistration: z.boolean().optional(),
  requireEmailVerification: z.boolean().optional(),
  disableOrgCreation: z.boolean().optional(),
  maintenanceMode: z.boolean().optional(),
  siteNotice: z.string().max(5000).optional(),
  mailer: mailerSettingsSchema.optional(),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type CreateRepoInput = z.infer<typeof createRepoSchema>;
export type CreateIssueInput = z.infer<typeof createIssueSchema>;
export type CreatePullInput = z.infer<typeof createPullSchema>;
export type CreateReviewInput = z.infer<typeof createReviewSchema>;
export type MergePullInput = z.infer<typeof mergePullSchema>;
export type BranchProtectionInput = z.infer<typeof branchProtectionSchema>;
export type CreateWebhookInput = z.infer<typeof createWebhookSchema>;
