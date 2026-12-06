/**
 * Global enum constants — the database layer stores these as String; this file is the single source of truth.
 */

export const USER_TYPES = ['user', 'org'] as const;
export type UserType = (typeof USER_TYPES)[number];

export const VISIBILITIES = ['public', 'limited', 'private'] as const;
export type Visibility = (typeof VISIBILITIES)[number];

export const REPO_VISIBILITIES = ['public', 'private'] as const;
export type RepoVisibility = (typeof REPO_VISIBILITIES)[number];

/** Permission levels, ordered from lowest to highest */
export const PERMISSION_LEVELS = ['none', 'read', 'write', 'admin', 'owner'] as const;
export type PermissionLevel = (typeof PERMISSION_LEVELS)[number];

export const PERMISSION_RANK: Record<PermissionLevel, number> = {
  none: 0,
  read: 1,
  write: 2,
  admin: 3,
  owner: 4,
};

export function maxPermission(a: PermissionLevel, b: PermissionLevel): PermissionLevel {
  return PERMISSION_RANK[a] >= PERMISSION_RANK[b] ? a : b;
}

export function permissionAtLeast(have: PermissionLevel, need: PermissionLevel): boolean {
  return PERMISSION_RANK[have] >= PERMISSION_RANK[need];
}

/** Repository feature units */
export const REPO_UNITS = [
  'code',
  'issues',
  'pulls',
  'wiki',
  'releases',
  'actions',
  'packages',
  'projects',
  'settings',
] as const;
export type RepoUnit = (typeof REPO_UNITS)[number];

export const DEFAULT_REPO_UNITS: RepoUnit[] = [
  'code',
  'issues',
  'pulls',
  'releases',
  'wiki',
  'actions',
  'packages',
  'projects',
];

export const ORG_ROLES = ['owner', 'admin', 'member'] as const;
export type OrgRole = (typeof ORG_ROLES)[number];

/** PAT scope */
export const TOKEN_SCOPES = [
  'repo:read',
  'repo:write',
  'repo:admin',
  'issue:read',
  'issue:write',
  'pull:read',
  'pull:write',
  'org:read',
  'org:admin',
  'user:read',
  'user:write',
  'package:read',
  'package:write',
  'actions:read',
  'actions:write',
  'notification:read',
  'admin:site',
] as const;
export type TokenScope = (typeof TOKEN_SCOPES)[number];

export const ISSUE_STATES = ['open', 'closed'] as const;
export type IssueState = (typeof ISSUE_STATES)[number];

export const PULL_STATES = ['open', 'closed', 'merged'] as const;
export type PullState = (typeof PULL_STATES)[number];

export const MERGE_STYLES = ['merge', 'squash', 'rebase'] as const;
export type MergeStyle = (typeof MERGE_STYLES)[number];

export const MERGEABLE_STATES = ['mergeable', 'conflicting', 'checking', 'unknown'] as const;
export type MergeableState = (typeof MERGEABLE_STATES)[number];

export const REVIEW_STATES = [
  'pending',
  'approved',
  'changes_requested',
  'commented',
  'dismissed',
] as const;
export type ReviewState = (typeof REVIEW_STATES)[number];

export const COMMENT_KINDS = ['comment', 'review_comment', 'review_summary', 'system'] as const;
export type CommentKind = (typeof COMMENT_KINDS)[number];

export const SIGNATURE_STATES = [
  'verified',
  'unverified',
  'unsigned',
  'expired',
  'revoked',
  'unknown_key',
  'bad_signature',
] as const;
export type SignatureState = (typeof SIGNATURE_STATES)[number];

export const WEBHOOK_EVENTS = [
  'push',
  'create',
  'delete',
  'fork',
  'issues',
  'issue_comment',
  'pull_request',
  'pull_request_review',
  'pull_request_comment',
  'release',
  'wiki',
  'package',
  'status',
  'workflow_run',
  'workflow_job',
  'repository',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export const RUN_STATUSES = [
  'queued',
  'in_progress',
  'success',
  'failure',
  'cancelled',
  'skipped',
  'timed_out',
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const PACKAGE_TYPES = ['generic', 'npm', 'docker', 'pypi', 'maven'] as const;
export type PackageType = (typeof PACKAGE_TYPES)[number];

export const NOTIFICATION_KINDS = [
  'issue',
  'pull',
  'review_request',
  'mention',
  'commit',
  'release',
  'workflow_run',
  'repo_transfer',
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export const ACTIVITY_KINDS = [
  'create_repo',
  'push',
  'create_issue',
  'close_issue',
  'create_pull',
  'merge_pull',
  'comment',
  'star',
  'fork',
  'create_release',
  'create_branch',
  'create_tag',
  'wiki_edit',
] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export const REACTIONS = [
  '+1',
  '-1',
  'laugh',
  'hooray',
  'confused',
  'heart',
  'rocket',
  'eyes',
] as const;
export type ReactionContent = (typeof REACTIONS)[number];

/** Reserved names: cannot be used as user, organization, or repository names */
export const RESERVED_NAMES = [
  'admin',
  'api',
  'assets',
  'attachments',
  'avatar',
  'avatars',
  'commits',
  'debug',
  'docs',
  'explore',
  'favicon.ico',
  'graph',
  'help',
  'install',
  'issues',
  'javascripts',
  'login',
  'logout',
  'manifest.json',
  'metrics',
  'milestones',
  'new',
  'notifications',
  'openapi.json',
  'org',
  'orgs',
  'packages',
  'pulls',
  'raw',
  'repo',
  'repos',
  'robots.txt',
  'search',
  'security',
  'settings',
  'signin',
  'signup',
  'ssh_info',
  'static',
  'stars',
  'swagger',
  'user',
  'users',
  'v1',
  'v2',
  'internal',
  '_next',
  '.well-known',
] as const;

export const AUDIT_ACTIONS = {
  userLogin: 'user.login',
  userLoginFailed: 'user.login_failed',
  userLogout: 'user.logout',
  userRegister: 'user.register',
  userPasswordChange: 'user.password_change',
  userTwoFactorEnable: 'user.2fa_enable',
  userTwoFactorDisable: 'user.2fa_disable',
  userUpdate: 'user.update',
  userAvatarUpdate: 'user.avatar_update',
  userAvatarDelete: 'user.avatar_delete',
  userDelete: 'user.delete',
  tokenCreate: 'token.create',
  tokenRevoke: 'token.revoke',
  keyAdd: 'key.add',
  keyRemove: 'key.remove',
  repoCreate: 'repo.create',
  repoDelete: 'repo.delete',
  repoUpdate: 'repo.update',
  repoTransfer: 'repo.transfer',
  repoVisibility: 'repo.visibility_change',
  repoArchive: 'repo.archive',
  repoFork: 'repo.fork',
  repoPush: 'repo.push',
  branchProtectionUpdate: 'branch.protection_update',
  pullMerge: 'pr.merge',
  releaseCreate: 'release.create',
  orgCreate: 'org.create',
  orgAvatarUpdate: 'org.avatar_update',
  orgAvatarDelete: 'org.avatar_delete',
  orgMemberAdd: 'org.member_add',
  orgMemberRemove: 'org.member_remove',
  orgTeamUpdate: 'org.team_update',
  webhookCreate: 'webhook.create',
  webhookDelete: 'webhook.delete',
  adminSettingsUpdate: 'admin.settings_update',
  adminUserUpdate: 'admin.user_update',
  adminCronRun: 'admin.cron_run',
  adminRunnerDelete: 'admin.runner_delete',
  adminQueueAction: 'admin.queue_action',
  packagePublish: 'package.publish',
  packageDelete: 'package.delete',
} as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS];
