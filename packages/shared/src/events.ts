/** Internal event bus types (fanned out in the API process to webhooks / notifications / actions / stats) */
import type { WebhookEvent } from './enums.js';

export interface EventActor {
  id: string | null;
  username: string;
}

export interface EventRepo {
  id: string;
  ownerId: string;
  ownerName: string;
  name: string;
  fullName: string;
  isPrivate: boolean;
}

export interface PushedCommit {
  sha: string;
  message: string;
  authorName: string;
  authorEmail: string;
  timestamp: string;
}

export interface RefChange {
  refName: string;
  oldSha: string;
  newSha: string;
  changeType: 'create' | 'update' | 'delete' | 'force';
  commits: PushedCommit[];
}

export type DomainEvent =
  | {
      type: 'push';
      repo: EventRepo;
      actor: EventActor;
      protocol: 'http' | 'ssh' | 'web';
      changes: RefChange[];
      ip: string;
    }
  | { type: 'repository.created' | 'repository.deleted'; repo: EventRepo; actor: EventActor }
  | {
      type: 'repository.transferred';
      repo: EventRepo;
      actor: EventActor;
      previousOwner: string;
    }
  | { type: 'fork'; repo: EventRepo; actor: EventActor; forkRepo: EventRepo }
  | {
      type: 'issues';
      action: 'opened' | 'closed' | 'reopened' | 'edited' | 'assigned' | 'unassigned' | 'labeled' | 'unlabeled' | 'milestoned' | 'deleted';
      repo: EventRepo;
      actor: EventActor;
      issueId: string;
      issueIndex: number;
    }
  | {
      type: 'issue_comment';
      action: 'created' | 'edited' | 'deleted';
      repo: EventRepo;
      actor: EventActor;
      issueId: string;
      issueIndex: number;
      commentId: string;
      isPull: boolean;
    }
  | {
      type: 'pull_request';
      action:
        | 'opened'
        | 'closed'
        | 'reopened'
        | 'edited'
        | 'merged'
        | 'synchronized'
        | 'assigned'
        | 'review_requested'
        | 'ready_for_review';
      repo: EventRepo;
      actor: EventActor;
      pullId: string;
      pullIndex: number;
      headSha?: string;
    }
  | {
      type: 'pull_request_review';
      action: 'submitted' | 'dismissed';
      repo: EventRepo;
      actor: EventActor;
      pullId: string;
      pullIndex: number;
      reviewId: string;
      state: string;
    }
  | {
      type: 'release';
      action: 'published' | 'updated' | 'deleted';
      repo: EventRepo;
      actor: EventActor;
      releaseId: string;
      tagName: string;
    }
  | {
      type: 'create' | 'delete';
      repo: EventRepo;
      actor: EventActor;
      refName: string;
      refType: 'branch' | 'tag';
    }
  | { type: 'wiki'; action: 'created' | 'edited' | 'deleted'; repo: EventRepo; actor: EventActor; slug: string }
  | {
      type: 'workflow_run';
      action: 'queued' | 'completed';
      repo: EventRepo;
      actor: EventActor;
      runId: string;
      runIndex: number;
      status: string;
    }
  | {
      type: 'package';
      action: 'published' | 'deleted';
      repo: EventRepo | null;
      actor: EventActor;
      packageId: string;
      packageType: string;
      packageName: string;
      version: string;
    }
  | {
      type: 'status';
      repo: EventRepo;
      actor: EventActor;
      sha: string;
      state: string;
      context: string;
      targetUrl: string;
      description: string;
    }
  | {
      type: 'star';
      action: 'created' | 'deleted';
      repo: EventRepo;
      actor: EventActor;
    };

export type DomainEventType = DomainEvent['type'];

/** Domain event → webhook event name */
export function toWebhookEvent(type: DomainEventType): WebhookEvent | null {
  const map: Partial<Record<DomainEventType, WebhookEvent>> = {
    push: 'push',
    'repository.created': 'repository',
    'repository.deleted': 'repository',
    'repository.transferred': 'repository',
    fork: 'fork',
    issues: 'issues',
    issue_comment: 'issue_comment',
    pull_request: 'pull_request',
    pull_request_review: 'pull_request_review',
    release: 'release',
    create: 'create',
    delete: 'delete',
    wiki: 'wiki',
    workflow_run: 'workflow_run',
    package: 'package',
    status: 'status',
  };
  return map[type] ?? null;
}
