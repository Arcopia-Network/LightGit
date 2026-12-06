import type { AuditService } from './audit.js';
import type { AuthService } from './auth.js';
import type { PermissionService } from './permissions.js';
import type { SetupService } from './setup.js';
import type { GitService } from './git.js';
import type { RepoService } from './repos.js';
import type { PushService } from './push.js';
import type { KeyService } from './keys.js';
import type { SignatureService } from './signatures.js';
import type { ProtectionService } from './protection.js';
import type { LfsService } from './lfs.js';
import type { ReleaseService } from './releases.js';
import type { ContributionService } from './contributions.js';
import type { IssueService } from './issues.js';
import type { PullService } from './pulls.js';
import type { NotificationService } from './notifications.js';
import type { MailerService } from './mailer.js';
import type { BoardService } from './boards.js';
import type { WikiService } from './wiki.js';
import type { WebhookService } from './webhooks.js';
import type { WebhookPayloadService } from './webhook-payloads.js';
import type { ActionsService } from '../actions/service.js';
import type { PackageService } from './packages.js';
import type { SearchService } from './search.js';

/**
 * Service registry: services attach their instances at startup.
 */
export interface ServiceRegistry {
  audit: AuditService;
  auth: AuthService;
  perms: PermissionService;
  setup: SetupService;
  git: GitService;
  repos: RepoService;
  push: PushService;
  keys: KeyService;
  signatures: SignatureService;
  protection: ProtectionService;
  lfs: LfsService;
  releases: ReleaseService;
  contributions: ContributionService;
  issues: IssueService;
  pulls: PullService;
  notifications: NotificationService;
  mailer: MailerService;
  boards: BoardService;
  wiki: WikiService;
  webhooks: WebhookService;
  webhookPayloads: WebhookPayloadService;
  actions: ActionsService;
  packages: PackageService;
  search: SearchService;
}
