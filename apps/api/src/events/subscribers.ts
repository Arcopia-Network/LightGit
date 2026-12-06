/**
 * Wiring of domain events to their consumers. Each subscriber runs
 * asynchronously and in isolation (failures are logged by the bus).
 */
import type { AppContext } from '../context.js';
import { moduleLogger } from '../lib/logger.js';

export function registerSubscribers(ctx: AppContext): void {
  const log = moduleLogger(ctx.logger, 'events');

  // Webhooks and notifications see every event
  ctx.events.onAny((event) => ctx.services.webhooks.onEvent(event));
  ctx.events.onAny((event) => ctx.services.notifications.onEvent(event));
  ctx.events.onAny((event) => ctx.services.actions.onEvent(event));

  ctx.events.on('push', async (event) => {
    if (event.changes.length === 0) return;
    // Pull requests: synchronise heads, refresh bases, detect manual merges
    await ctx.services.pulls.onPush(event.repo.id, event.changes, event.actor);
    for (const c of event.changes) {
      if (c.refName.startsWith('refs/heads/') && c.changeType !== 'delete') {
        await ctx.services.pulls.detectManualMerges(event.repo.id, c.refName.slice('refs/heads/'.length), c.newSha);
      }
    }
    // Closing keywords / commit references
    await ctx.services.issues.onPush(event);
  });

  // Code search index follows the default branch
  ctx.events.on('push', async (event) => {
    const repo = await ctx.services.repos.byId(event.repo.id).catch(() => null);
    if (!repo) return;
    if (event.changes.some((c) => c.refName === `refs/heads/${repo.defaultBranch}`)) await ctx.services.search.schedule(repo.id);
  });
  ctx.events.on('repository.created', async (event) => {
    await ctx.services.search.schedule(event.repo.id);
  });

  ctx.events.on('wiki', async (event) => {
    // Pushes to <repo>.wiki.git (slug empty) need a reindex; web edits reindex themselves
    if (event.slug) return;
    const repo = await ctx.services.repos.byId(event.repo.id).catch(() => null);
    if (repo) {
      const pages = await ctx.services.wiki.reindex(repo);
      log.debug({ repo: event.repo.fullName, pages }, 'wiki reindexed after push');
    }
  });
}
