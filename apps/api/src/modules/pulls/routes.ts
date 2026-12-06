import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError, createPullSchema, createReviewSchema, mergePullSchema, nameSchema, paginationSchema, safeJsonParse } from '@lightgit/shared';
import { requireUser } from '../../plugins/auth.js';
import { serializeUserBrief } from '../../serializers.js';
import { pageArgs, sendPage } from '../util.js';
import { loadRepo, repoParams } from '../repos/common.js';
import { serializeCommits } from '../repos/commit-serializer.js';
import { serializeComment, serializeIssue } from '../issues/routes.js';
import type { PullWithIssue } from '../../services/pulls.js';
import type { RepoWithOwner } from '../../services/repos.js';

const pullParams = repoParams.extend({ index: z.coerce.number().int().min(1) });

export const pullRoutes: FastifyPluginAsyncZod = async (app) => {
  const { ctx } = app;
  const svc = ctx.services.pulls;
  const limits = { maxFiles: ctx.config.git.max_diff_files, maxLines: ctx.config.git.max_diff_lines, maxLineChars: ctx.config.git.max_diff_line_chars };

  async function load(req: Parameters<typeof loadRepo>[1], params: { owner: string; repo: string; index: number }, level: 'read' | 'write' = 'read') {
    const { repo } = await loadRepo(ctx, req, params, 'pulls', level);
    const pull = await svc.get(repo.id, params.index);
    return { repo, pull };
  }

  async function serialize(repo: RepoWithOwner, pull: PullWithIssue) {
    const headRepo = await svc.headRepo(pull);
    const [requested, mergedBy] = await Promise.all([
      ctx.prisma.reviewRequest.findMany({ where: { pullId: pull.id } }),
      pull.mergedById ? ctx.prisma.user.findUnique({ where: { id: pull.mergedById } }) : null,
    ]);
    const users = await ctx.prisma.user.findMany({ where: { id: { in: requested.map((r) => r.userId).filter((x): x is string => Boolean(x)) } } });
    const teams = await ctx.prisma.team.findMany({ where: { id: { in: requested.map((r) => r.teamId).filter((x): x is string => Boolean(x)) } } });
    return {
      ...serializeIssue(repo, pull.issue),
      pullId: pull.id,
      state: pull.prState,
      isDraft: pull.isDraft,
      base: { ref: pull.baseBranch, sha: pull.baseSha, repo: `${repo.owner.username}/${repo.name}` },
      head: { ref: pull.headBranch, sha: pull.headSha, label: pull.headLabel, repo: headRepo ? `${headRepo.owner.username}/${headRepo.name}` : null },
      mergeBase: pull.mergeBaseSha,
      mergeableState: pull.mergeableState,
      conflictedFiles: safeJsonParse<string[]>(pull.conflictedFilesJson, []),
      reviewState: pull.reviewState,
      requestedReviewers: users.map(serializeUserBrief),
      requestedTeams: teams.map((t) => ({ id: t.id, name: t.name })),
      merged: pull.prState === 'merged',
      mergedAt: pull.mergedAt?.toISOString() ?? null,
      mergedBy: mergedBy ? serializeUserBrief(mergedBy) : null,
      mergeCommitSha: pull.mergeCommitSha || null,
      mergeStyle: pull.mergeStyle,
      numCommits: pull.numCommits,
      numFilesChanged: pull.numFilesChanged,
      additions: pull.numAdditions,
      deletions: pull.numDeletions,
    };
  }

  /* ----------------------------- list / create ---------------------------- */

  app.get(
    '/repos/:owner/:repo/pulls',
    {
      schema: {
        tags: ['pulls'],
        summary: 'List pull requests',
        params: repoParams,
        querystring: paginationSchema.extend({
          state: z.enum(['open', 'closed', 'merged', 'all']).default('open'),
          base: z.string().max(255).optional(),
          head: z.string().max(255).optional(),
          author: z.string().max(100).optional(),
          reviewRequested: z.string().max(100).optional(),
          q: z.string().max(200).optional(),
        }),
      },
    },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'pulls', 'read');
      const { skip, take, page, limit } = pageArgs(req.query);
      const reviewer = req.query.reviewRequested === '@me' ? req.user?.id : req.query.reviewRequested ? (await ctx.prisma.user.findUnique({ where: { usernameLower: req.query.reviewRequested.toLowerCase() } }))?.id : undefined;
      const where = {
        repoId: repo.id,
        issue: {
          deletedAt: null,
          ...(req.query.author ? { poster: { usernameLower: req.query.author.toLowerCase() } } : {}),
          ...(req.query.q ? { title: { contains: req.query.q } } : {}),
        },
        ...(req.query.state === 'all' ? {} : req.query.state === 'closed' ? { prState: { in: ['closed', 'merged'] } } : { prState: req.query.state }),
        ...(req.query.base ? { baseBranch: req.query.base } : {}),
        ...(req.query.head ? { headLabel: { contains: req.query.head } } : {}),
        ...(reviewer ? { requestedReviewers: { some: { userId: reviewer } } } : {}),
      };
      const { prState: _state, ...withoutState } = where as typeof where & { prState?: unknown };
      void _state;
      const [rows, total, openCount, closedCount] = await Promise.all([
        ctx.prisma.pullRequest.findMany({ where, include: { issue: { include: { labels: { include: { label: true } }, assignees: { include: { user: true } }, milestone: true, poster: true } } }, orderBy: { index: 'desc' }, skip, take }),
        ctx.prisma.pullRequest.count({ where }),
        ctx.prisma.pullRequest.count({ where: { ...withoutState, prState: 'open' } }),
        ctx.prisma.pullRequest.count({ where: { ...withoutState, prState: { in: ['closed', 'merged'] } } }),
      ]);
      void reply.header('X-Open-Count', String(openCount)).header('X-Closed-Count', String(closedCount));
      const page_ = sendPage(
        reply,
        rows.map((p) => ({
          ...serializeIssue(repo, p.issue),
          state: p.prState,
          isDraft: p.isDraft,
          head: p.headLabel,
          base: p.baseBranch,
          reviewState: p.reviewState,
          mergeableState: p.mergeableState,
          numCommits: p.numCommits,
          additions: p.numAdditions,
          deletions: p.numDeletions,
        })),
        total,
        page,
        limit,
      );
      return { ...page_, openCount, closedCount };
    },
  );

  app.post(
    '/repos/:owner/:repo/pulls',
    { schema: { tags: ['pulls'], summary: 'Open a pull request (head may be "owner:branch" from a fork)', params: repoParams, body: createPullSchema }, preHandler: requireUser },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'pulls', 'read');
      if (repo.isArchived) throw AppError.forbidden('This repository is archived');
      const pull = await svc.create(repo, req.body, req);
      return reply.status(201).send(await serialize(repo, pull));
    },
  );

  app.get('/repos/:owner/:repo/pulls/:index', { schema: { tags: ['pulls'], params: pullParams } }, async (req) => {
    const { repo, pull } = await load(req, req.params);
    return serialize(repo, pull);
  });

  app.patch(
    '/repos/:owner/:repo/pulls/:index',
    {
      schema: {
        tags: ['pulls'],
        summary: 'Edit, close, reopen or change draft state',
        params: pullParams,
        body: z.object({ title: z.string().min(1).max(255).optional(), body: z.string().max(65536).optional(), state: z.enum(['open', 'closed']).optional(), isDraft: z.boolean().optional(), base: z.string().max(255).optional(), milestoneId: z.string().nullish() }),
      },
      preHandler: requireUser,
    },
    async (req) => {
      const { repo, pull } = await load(req, req.params);
      if (req.body.title !== undefined || req.body.body !== undefined || req.body.milestoneId !== undefined) {
        await ctx.services.issues.update(repo, pull.issue, { title: req.body.title, body: req.body.body, milestoneId: req.body.milestoneId }, req);
      }
      if (req.body.base && req.body.base !== pull.baseBranch) {
        const perm = await ctx.services.perms.repoPermission(req.auth, repo);
        if (!['write', 'admin', 'owner'].includes(perm.units.pulls) && pull.issue.posterId !== req.user?.id) throw AppError.forbidden();
        if (!(await ctx.services.git.open(repo).refExists(`refs/heads/${req.body.base}`))) throw AppError.unprocessable('Base branch does not exist');
        await ctx.prisma.pullRequest.update({ where: { id: pull.id }, data: { baseBranch: req.body.base } });
        await ctx.services.issues.event(pull.issueId, req.user?.id ?? null, 'base_changed', { from: pull.baseBranch, to: req.body.base });
        await svc.refresh(repo, pull.id);
      }
      if (req.body.isDraft !== undefined && req.body.isDraft !== pull.isDraft) await svc.setDraft(repo, pull, req.body.isDraft, req);
      if (req.body.state && req.body.state !== (pull.prState === 'merged' ? 'closed' : pull.prState)) await svc.setState(repo, await svc.get(repo.id, pull.index), req.body.state, req);
      return serialize(repo, await svc.get(repo.id, pull.index));
    },
  );

  /* ------------------------------ diff data ------------------------------ */

  app.get('/repos/:owner/:repo/pulls/:index/commits', { schema: { tags: ['pulls'], params: pullParams } }, async (req) => {
    const { repo, pull } = await load(req, req.params);
    const git = ctx.services.git.open(repo);
    const head = (await git.resolve(svc.headRef(pull.index))) ?? pull.headSha;
    const commits = await git.commitsBetween(pull.mergeBaseSha || pull.baseSha, head, 250);
    return serializeCommits(ctx, repo, git, commits);
  });

  app.get(
    '/repos/:owner/:repo/pulls/:index/files',
    { schema: { tags: ['pulls'], summary: 'Changed files with diff hunks', params: pullParams, querystring: z.object({ commit: z.string().max(64).optional(), context: z.coerce.number().int().min(0).max(50).default(3) }) } },
    async (req) => {
      const { repo, pull } = await load(req, req.params);
      const git = ctx.services.git.open(repo);
      const head = req.query.commit ?? ((await git.resolve(svc.headRef(pull.index))) ?? pull.headSha);
      const base = req.query.commit ? ((await git.commit(head))?.parents[0] ?? pull.mergeBaseSha) : pull.mergeBaseSha || pull.baseSha;
      return git.diff(base, head, limits, { contextLines: req.query.context });
    },
  );

  app.get('/repos/:owner/:repo/pulls/:index.diff', { schema: { tags: ['pulls'], params: pullParams } }, async (req, reply) => {
    const { repo, pull } = await load(req, req.params);
    const git = ctx.services.git.open(repo);
    const text = await git.git.text(['diff', '--no-color', pull.mergeBaseSha || pull.baseSha, pull.headSha], { cwd: git.dir, maxBuffer: 256 * 1024 * 1024 });
    return reply.type('text/plain; charset=utf-8').send(text);
  });

  app.get('/repos/:owner/:repo/pulls/:index.patch', { schema: { tags: ['pulls'], params: pullParams } }, async (req, reply) => {
    const { repo, pull } = await load(req, req.params);
    return reply.type('text/plain; charset=utf-8').send(await ctx.services.git.open(repo).patch(pull.mergeBaseSha || pull.baseSha, pull.headSha));
  });

  /* ------------------------------- merging ------------------------------- */

  app.get('/repos/:owner/:repo/pulls/:index/merge', { schema: { tags: ['pulls'], summary: 'Merge requirements and mergeability', params: pullParams } }, async (req) => {
    const { repo, pull } = await load(req, req.params);
    return svc.mergeCheck(repo, pull.id, req.user);
  });

  app.post(
    '/repos/:owner/:repo/pulls/:index/merge',
    { schema: { tags: ['pulls'], summary: 'Merge (merge commit, squash or rebase)', params: pullParams, body: mergePullSchema }, preHandler: requireUser },
    async (req) => {
      const { repo, pull } = await load(req, req.params, 'write');
      const res = await svc.merge(repo, pull, req.body, req);
      return { merged: true, sha: res.sha, style: res.style };
    },
  );

  app.post(
    '/repos/:owner/:repo/pulls/:index/update',
    { schema: { tags: ['pulls'], summary: 'Update the head branch with the base branch', params: pullParams, body: z.object({ style: z.enum(['merge', 'rebase']).default('merge') }).default({ style: 'merge' }) }, preHandler: requireUser },
    async (req) => {
      const { repo, pull } = await load(req, req.params);
      return { sha: await svc.updateBranch(repo, pull, req.body.style, req) };
    },
  );

  app.delete('/repos/:owner/:repo/pulls/:index/branch', { schema: { tags: ['pulls'], summary: 'Delete the head branch of a merged/closed PR', params: pullParams }, preHandler: requireUser }, async (req) => {
    const { pull } = await load(req, req.params);
    if (pull.prState === 'open') throw AppError.unprocessable('Close or merge the pull request first');
    await svc.deleteHeadBranch(pull, req);
    return { ok: true };
  });

  /* ------------------------------- reviews ------------------------------- */

  const reviewOut = async (r: import('@lightgit/db').Review) => {
    const reviewer = r.reviewerId ? await ctx.prisma.user.findUnique({ where: { id: r.reviewerId } }) : null;
    return {
      id: r.id,
      state: r.state,
      body: r.bodyMarkdown,
      commitSha: r.commitSha,
      isStale: r.isStale,
      dismissReason: r.dismissReason,
      reviewer: reviewer ? serializeUserBrief(reviewer) : null,
      submittedAt: r.submittedAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
    };
  };

  app.get('/repos/:owner/:repo/pulls/:index/reviews', { schema: { tags: ['pulls'], params: pullParams } }, async (req) => {
    const { pull } = await load(req, req.params);
    const rows = await ctx.prisma.review.findMany({
      where: { pullId: pull.id, OR: [{ state: { not: 'pending' } }, ...(req.user ? [{ reviewerId: req.user.id }] : [])] },
      orderBy: { createdAt: 'asc' },
    });
    return Promise.all(rows.map(reviewOut));
  });

  app.post(
    '/repos/:owner/:repo/pulls/:index/reviews',
    { schema: { tags: ['pulls'], summary: 'Submit a review with inline comments', params: pullParams, body: createReviewSchema }, preHandler: requireUser },
    async (req, reply) => {
      const { repo, pull } = await load(req, req.params);
      return reply.status(201).send(await reviewOut(await svc.submitReview(repo, pull, req.body, req)));
    },
  );

  app.post(
    '/repos/:owner/:repo/pulls/:index/reviews/:reviewId/dismiss',
    { schema: { tags: ['pulls'], params: pullParams.extend({ reviewId: z.string() }), body: z.object({ reason: z.string().min(1).max(1000) }) }, preHandler: requireUser },
    async (req) => {
      const { repo, pull } = await load(req, req.params);
      const review = await ctx.prisma.review.findFirst({ where: { id: req.params.reviewId, pullId: pull.id } });
      if (!review) throw AppError.notFound('Review not found');
      await svc.dismissReview(repo, pull, review, req.body.reason, req);
      return reviewOut(await ctx.prisma.review.findUniqueOrThrow({ where: { id: review.id } }));
    },
  );

  app.route({
    method: ['POST', 'DELETE'],
    url: '/repos/:owner/:repo/pulls/:index/requested_reviewers',
    schema: { tags: ['pulls'], summary: 'Request (POST) or remove (DELETE) reviewers', params: pullParams, body: z.object({ reviewers: z.array(nameSchema).max(20).default([]), teams: z.array(z.string().max(60)).max(10).default([]) }) },
    preHandler: requireUser,
    handler: async (req) => {
      const { repo, pull } = await load(req, req.params);
      await svc.requestReviewers(repo, pull, req.body.reviewers, req.body.teams, req.method === 'DELETE', req);
      return serialize(repo, await svc.get(repo.id, pull.index));
    },
  });

  /* ------------------------ inline review comments ------------------------ */

  app.get('/repos/:owner/:repo/pulls/:index/comments', { schema: { tags: ['pulls'], summary: 'Review comment threads', params: pullParams } }, async (req) => {
    const { pull } = await load(req, req.params);
    const rows = await ctx.prisma.comment.findMany({
      where: {
        issueId: pull.issueId,
        kind: 'review_comment',
        deletedAt: null,
        // Comments of a pending review are only visible to their author
        OR: [{ review: { state: { not: 'pending' } } }, ...(req.user ? [{ authorId: req.user.id }] : [])],
      },
      include: { author: true },
      orderBy: { createdAt: 'asc' },
    });
    const reactions = await ctx.services.issues.reactionSummary({ commentIds: rows.map((r) => r.id) }, req.user?.id ?? null);
    const roots = rows.filter((r) => !r.replyToId);
    return roots.map((root) => ({
      ...serializeComment(root, reactions.get(root.id) ?? []),
      replies: rows.filter((r) => r.replyToId === root.id).map((r) => serializeComment(r, reactions.get(r.id) ?? [])),
    }));
  });

  app.post(
    '/repos/:owner/:repo/pulls/:index/comments',
    {
      schema: {
        tags: ['pulls'],
        summary: 'Add a single inline comment or reply to a thread',
        params: pullParams,
        body: z.union([
          z.object({ replyTo: z.string(), body: z.string().min(1).max(65536) }),
          z.object({ path: z.string().min(1).max(4096), side: z.enum(['LEFT', 'RIGHT']).default('RIGHT'), line: z.number().int().min(1), startLine: z.number().int().min(1).optional(), body: z.string().min(1).max(65536), commitSha: z.string().optional() }),
        ]),
      },
      preHandler: requireUser,
    },
    async (req, reply) => {
      const { repo, pull } = await load(req, req.params);
      if ('replyTo' in req.body) {
        const parent = await ctx.prisma.comment.findFirst({ where: { id: req.body.replyTo, issueId: pull.issueId, deletedAt: null } });
        if (!parent) throw AppError.notFound('Comment not found');
        const c = await svc.reply(repo, pull, parent, req.body.body, req);
        return reply.status(201).send(serializeComment(await ctx.prisma.comment.findUniqueOrThrow({ where: { id: c.id }, include: { author: true } }), []));
      }
      // A single comment is a review of kind "commented" with one inline comment
      const review = await svc.submitReview(repo, pull, { event: 'COMMENT', body: '', commitSha: req.body.commitSha, comments: [req.body] }, req);
      const c = await ctx.prisma.comment.findFirstOrThrow({ where: { reviewId: review.id, kind: 'review_comment' }, include: { author: true }, orderBy: { createdAt: 'desc' } });
      return reply.status(201).send(serializeComment(c, []));
    },
  );

  for (const [path, resolved] of [['resolve', true], ['unresolve', false]] as const) {
    app.post(
      `/repos/:owner/:repo/pulls/:index/comments/:commentId/${path}`,
      { schema: { tags: ['pulls'], summary: `${path} a review thread`, params: pullParams.extend({ commentId: z.string() }) }, preHandler: requireUser },
      async (req) => {
        const { repo, pull } = await load(req, req.params);
        const c = await ctx.prisma.comment.findFirst({ where: { id: req.params.commentId, issueId: pull.issueId, kind: 'review_comment' } });
        if (!c) throw AppError.notFound('Comment not found');
        await svc.setResolved(repo, pull, c, resolved, req);
        return { resolved };
      },
    );
  }
};
