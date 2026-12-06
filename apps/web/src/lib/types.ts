/**
 * Response shapes of the LightGit REST API (subset used by the web UI).
 * They mirror the serializers in apps/api/src.
 */

export type Visibility = 'public' | 'limited' | 'private';
export type PermissionLevel = 'none' | 'read' | 'write' | 'admin' | 'owner';

export interface Page<T> {
  data: T[];
  page: number;
  limit: number;
  total: number;
}

export interface UserBrief {
  id: string;
  username: string;
  fullName: string;
  avatarUrl: string;
  type: 'user' | 'org';
}

export interface UserPublic extends UserBrief {
  bio: string;
  website: string;
  location: string;
  company: string;
  isAdmin: boolean;
  visibility: Visibility;
  numRepos: number;
  numFollowers: number;
  numFollowing: number;
  createdAt: string;
}

export interface UserPrivate extends UserPublic {
  email: string | null;
  emailVerified: boolean;
  emailNotifications: boolean;
  twoFactorEnabled: boolean;
  isActive: boolean;
  isRestricted: boolean;
  lastLoginAt: string | null;
}

export interface Me {
  user: UserPrivate;
  authKind: string;
  scopes: string[] | null;
  orgs: Array<{ id: string; username: string; avatarUrl: string | null; fullName: string; role: string }>;
  unreadNotifications: number;
  twoFactorEnforced: boolean;
}

export interface Meta {
  appName: string;
  setupRequired: boolean;
  baseUrl: string;
  version: string;
  allowRegistration: boolean;
  siteNotice: string;
  maintenanceMode: boolean;
  ssh: { enabled: boolean; domain: string; port: number; user: string };
  lfs: boolean;
  twoFactor: { enabled: boolean; enforce: boolean };
  features: { actions: boolean; packages: boolean; packageTypes: string[]; webhooks: boolean; mirror: boolean; fork: boolean };
  ui: {
    defaultTheme: 'system' | 'light' | 'dark';
    primaryColor: string;
    codeThemeLight: string;
    codeThemeDark: string;
    pageSize: number;
    enableAnimations: boolean;
    customFooter: string;
  };
  mergeStyles: MergeStyle[];
  tokenScopes: string[];
}

export type MergeStyle = 'merge' | 'squash' | 'rebase';
export type RepoUnit = 'code' | 'issues' | 'pulls' | 'wiki' | 'releases' | 'actions' | 'packages' | 'projects' | 'settings';

export interface Repo {
  id: string;
  owner: { id: string; username: string; avatarUrl: string; type: 'user' | 'org' };
  name: string;
  fullName: string;
  description: string;
  website: string;
  topics: string[];
  isPrivate: boolean;
  isArchived: boolean;
  isTemplate: boolean;
  isEmpty: boolean;
  isFork: boolean;
  isMirror: boolean;
  forkFromId: string | null;
  defaultBranch: string;
  enabledUnits: RepoUnit[];
  allowMerge: boolean;
  allowSquash: boolean;
  allowRebase: boolean;
  deleteBranchOnMerge: boolean;
  sizeBytes: number;
  numStars: number;
  numForks: number;
  numWatches: number;
  numIssues: number;
  numPulls: number;
  numReleases: number;
  cloneUrlHttp: string;
  cloneUrlSsh: string;
  permission?: PermissionLevel;
  lastPushedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RepoDetail extends Repo {
  permissions: Record<string, PermissionLevel>;
  viewer: { starred: boolean; watching: string | null };
  parent: { fullName: string; id: string } | null;
  mirror: { remoteUrl: string; lastSyncAt: string | null; interval?: string; enabled?: boolean; nextSyncAt?: string | null; lastError?: string } | null;
}

export interface CommitUser {
  name: string;
  email: string;
  date: string;
  user: { id: string; username: string; avatarUrl: string } | null;
}

export interface Signature {
  state: string;
  signerKeyId: string;
  signerEmail: string;
  reason: string;
  signer?: { username: string } | null;
}

export interface Commit {
  sha: string;
  shortSha: string;
  message: string;
  title: string;
  body: string;
  author: CommitUser;
  committer: CommitUser;
  parents: string[];
  signature: Signature | null;
}

export interface TreeEntry {
  name: string;
  path: string;
  type: 'file' | 'dir' | 'symlink' | 'submodule';
  mode: string;
  sha: string;
  size: number;
  isLfs: boolean;
  lastCommit: { sha: string; title: string; date: string; author: string } | null;
}

export interface Tree {
  ref: string;
  sha: string;
  path: string;
  entries: TreeEntry[];
  latestCommit: Commit | null;
  commitCount: number;
  readme: string | null;
}

export interface FileContent {
  ref: string;
  commitSha: string;
  path: string;
  name: string;
  sha: string;
  size: number;
  mode: string;
  type: string;
  language: string;
  isImage: boolean;
  isMarkdown: boolean;
  isBinary: boolean;
  isLfs: boolean;
  tooLarge: boolean;
  encoding: 'utf-8' | 'base64' | 'none';
  content: string | null;
  lines?: number;
  lfs?: { oid: string; size: number; stored: boolean };
  lastCommit?: { sha: string; title: string; date: string; author: string } | null;
}

export interface DiffLine {
  type: 'context' | 'add' | 'del' | 'meta';
  content: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface DiffFile {
  oldPath: string;
  newPath: string;
  status: 'added' | 'deleted' | 'modified' | 'renamed' | 'copied' | 'type_changed';
  oldMode: string | null;
  newMode: string | null;
  isBinary: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  truncated: boolean;
}

export interface Diff {
  files: DiffFile[];
  totalAdditions: number;
  totalDeletions: number;
  truncated: boolean;
}

export interface CommitStatus {
  context: string;
  state: 'pending' | 'success' | 'failure' | 'error';
  description: string;
  targetUrl: string;
}

export interface CommitDetail extends Commit {
  branches: string[];
  diff: Diff;
  statuses: CommitStatus[];
}

export interface Branch {
  name: string;
  sha: string;
  isDefault: boolean;
  ahead: number;
  behind: number;
  protected: boolean;
  commit: Commit;
}

export interface Tag {
  name: string;
  sha: string;
  commitSha: string;
  annotated: boolean;
  message: string;
  date: string | null;
  release: string | null;
}

export interface BlameRange {
  sha: string;
  author: { name: string; email: string; date: string; user: { username: string; avatarUrl: string } | null };
  summary: string;
  startLine: number;
  lines: Array<{ lineNo: number; content: string }>;
}

export interface Label {
  id: string;
  name: string;
  color: string;
  description: string;
  exclusive: boolean;
  numIssues?: number;
  numOpenIssues?: number;
}

export interface Milestone {
  id: string;
  title: string;
  description?: string;
  state: 'open' | 'closed';
  dueDate: string | null;
  openIssues?: number;
  closedIssues?: number;
  progress?: number;
  closedAt?: string | null;
}

export interface Reaction {
  content: string;
  count: number;
  users: string[];
  viewerReacted: boolean;
}

export interface Issue {
  id: string;
  number: number;
  title: string;
  body: string;
  state: 'open' | 'closed' | 'merged';
  isPull: boolean;
  isLocked: boolean;
  lockReason: string;
  numComments: number;
  author: UserBrief | null;
  labels: Label[];
  assignees: UserBrief[];
  milestone: Milestone | null;
  htmlUrl: string;
  closedAt: string | null;
  createdAt: string;
  updatedAt: string;
  reactions?: Reaction[];
  viewer?: { canEdit: boolean; canTriage: boolean; watching: string | null };
}

export interface Comment {
  id: string;
  kind: string;
  body: string;
  author: UserBrief | null;
  reviewId: string | null;
  path: string | null;
  side: 'LEFT' | 'RIGHT' | null;
  line: number | null;
  startLine: number | null;
  commitSha: string | null;
  diffHunk: string | null;
  replyToId: string | null;
  isResolved: boolean;
  isOutdated: boolean;
  reactions: Reaction[];
  editedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ReviewThread extends Comment {
  replies: Comment[];
}

export interface TimelineItem {
  type: 'comment' | 'event';
  createdAt: string;
  comment?: Comment;
  event?: { id: string; kind: string; actor: UserBrief | null; payload: Record<string, unknown> };
}

export interface PullRequest extends Issue {
  pullId: string;
  isDraft: boolean;
  base: { ref: string; sha: string; repo: string };
  head: { ref: string; sha: string; label: string; repo: string | null };
  mergeBase: string;
  mergeableState: string;
  conflictedFiles: string[];
  reviewState: string;
  requestedReviewers: UserBrief[];
  requestedTeams: Array<{ id: string; name: string }>;
  merged: boolean;
  mergedAt: string | null;
  mergedBy: UserBrief | null;
  mergeCommitSha: string | null;
  mergeStyle: string;
  numCommits: number;
  numFilesChanged: number;
  additions: number;
  deletions: number;
}

export interface MergeCheck {
  mergeable: boolean;
  state: 'mergeable' | 'conflicting' | 'blocked' | 'behind' | 'closed' | 'unknown';
  conflicts: string[];
  reasons: string[];
  approvals: number;
  requiredApprovals: number;
  changesRequested: number;
  statusChecks: Array<{ context: string; state: string }>;
  allowedStyles: MergeStyle[];
}

export interface Review {
  id: string;
  state: string;
  body: string;
  commitSha: string;
  isStale: boolean;
  dismissReason: string;
  reviewer: UserBrief | null;
  submittedAt: string | null;
  createdAt: string;
}

export interface Release {
  id: string;
  tagName: string;
  target: string;
  sha: string;
  title: string;
  body: string;
  isDraft: boolean;
  isPrerelease: boolean;
  numDownloads: number;
  author: UserBrief | null;
  assets: Array<{ id: string; name: string; size: number; contentType: string; sha256: string; downloads: number; downloadUrl: string; createdAt: string }>;
  archives: { zip: string; tarGz: string } | null;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BoardCard {
  id: string;
  note: string;
  position: number;
  issue: Issue | null;
}

export interface BoardColumn {
  id: string;
  title: string;
  kind: string;
  wipLimit: number;
  position: number;
  cards: BoardCard[];
}

export interface Board {
  id: string;
  title: string;
  description: string;
  state: string;
  template: string;
  columns: BoardColumn[];
  createdAt: string;
  updatedAt: string;
}

export interface BoardSummary {
  id: string;
  title: string;
  description: string;
  state: string;
  columns: number;
  cards: number;
  updatedAt: string;
}

export interface WikiPageMeta {
  slug: string;
  title: string;
  excerpt: string;
  lastCommitSha: string;
  updatedAt: string;
}

export interface WikiPage {
  slug: string;
  title: string;
  filePath: string;
  content: string;
  sha: string;
  revision: string | null;
  commit: { sha: string; message: string; author: { name: string; email: string; date: string } } | null;
}

export interface WikiRevision {
  sha: string;
  author: { name: string; email: string };
  date: string;
  message: string;
}

export interface ActionStep {
  number: number;
  name: string;
  status: string;
  exitCode: number | null;
  logOffset: number;
  logLength: number;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface ActionJob {
  id: string;
  key: string;
  name: string;
  status: string;
  needs: string[];
  runsOn: string[];
  matrix: Record<string, unknown>;
  outputs: Record<string, string>;
  exitCode: number | null;
  attempt: number;
  runner: { id: string; name: string } | null;
  logSize: number;
  startedAt: string | null;
  finishedAt: string | null;
  steps: ActionStep[];
}

export interface ActionRun {
  id: string;
  number: number;
  workflow: string;
  name: string;
  event: string;
  status: string;
  headSha: string;
  headBranch: string;
  pullId: string | null;
  actor: UserBrief | null;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number;
  createdAt: string;
  jobs?: ActionJob[];
  artifacts?: Array<{ id: string; name: string; size: number; sha256: string; expiresAt: string | null }>;
}

export interface Workflow {
  path: string;
  name: string;
  valid: boolean;
  error: string | null;
  triggers: string[];
  dispatchInputs?: Record<string, { description?: string; required?: boolean; default?: string; type?: string; options?: string[] }> | null;
  jobs?: string[];
}

export interface Notification {
  id: string;
  kind: string;
  title: string;
  status: 'unread' | 'read' | 'pinned';
  url: string;
  repo: string | null;
  subject: { number: number; state: string; isPull: boolean } | null;
  updatedAt: string;
}

export interface Activity {
  id: string;
  kind: string;
  refName: string;
  actor: UserBrief | null;
  repo: { id: string; owner: string; name: string; fullName: string; isPrivate: boolean } | null;
  payload: Record<string, unknown>;
  isPrivate: boolean;
  createdAt: string;
}

export interface Heatmap {
  from: string;
  to: string;
  total: number;
  max: number;
  days: Array<{ day: string; total: number; level: number; commits: number; issues: number; pulls: number; reviews: number }>;
}

export interface PackageSummary {
  id: string;
  type: string;
  name: string;
  description: string;
  isPrivate: boolean;
  numVersions: number;
  numDownloads: number;
  distTags: Record<string, string>;
  owner?: UserBrief;
  createdAt: string;
  updatedAt: string;
}

export interface CodeHit {
  repo: { id: string; owner: string; name: string; fullName: string; isPrivate: boolean };
  path: string;
  language: string;
  blobSha: string;
  matches: Array<{ line: number; text: string }>;
  totalMatches: number;
}

export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown; requestId?: string };
}

export interface Profile {
  id: string;
  type: 'user' | 'org';
  username: string;
  fullName: string;
  avatarUrl: string | null;
  bio: string;
  website: string;
  location: string;
  company: string;
  isAdmin: boolean;
  visibility: string;
  numRepos: number;
  numFollowers: number;
  numFollowing: number;
  createdAt: string;
  isFollowing: boolean;
  /** Present for organizations only */
  orgDefaultRepoPerm?: string;
  orgMembersVisible?: boolean;
  numMembers?: number;
  viewerRole?: string | null;
  canCreateRepo?: boolean;
}

export interface OrgMember {
  id: string;
  username: string;
  fullName: string;
  avatarUrl: string | null;
  role: string;
  isPublic: boolean;
}

export interface Team {
  id: string;
  name: string;
  description: string;
  permission: string;
  includesAllRepos: boolean;
  canCreateOrgRepo: boolean;
  units: Record<string, string>;
  numMembers: number;
  numRepos: number;
  createdAt: string;
}
