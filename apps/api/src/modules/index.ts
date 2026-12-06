/**
 * Module registry: route modules, root-level protocol routes and background jobs.
 */
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import type { BuildOptions } from '../app.js';
import { repoRoutes } from './repos/routes.js';
import { contentRoutes } from './repos/contents.js';
import { keyRoutes } from './repos/keys.js';
import { releaseRoutes } from './repos/releases.js';
import { gitHttpRoutes } from './git-http/routes.js';
import { issueRoutes } from './issues/routes.js';
import { pullRoutes } from './pulls/routes.js';
import { boardRoutes, notificationRoutes, webhookRoutes, wikiRoutes } from './collab/routes.js';
import { actionsRoutes } from '../actions/routes.js';
import { packageApiRoutes, packageProtocolRoutes } from '../packages/routes.js';
import { socialRoutes } from './social/routes.js';
import { webProxyRoutes } from '../web/proxy.js';
import { startSshServer } from '../ssh/server.js';
import { startScheduler } from '../jobs/scheduler.js';

export interface ModuleSet extends BuildOptions {
  /** Started after the HTTP server listens (SSH server, workers, cron) */
  background?: Array<() => Promise<void>>;
  shutdown?: Array<() => Promise<void>>;
}

export async function registerModules(ctx: AppContext): Promise<ModuleSet> {
  const extraApiModules: Array<(app: FastifyInstance) => Promise<void>> = [
    repoRoutes as unknown as (app: FastifyInstance) => Promise<void>,
    contentRoutes as unknown as (app: FastifyInstance) => Promise<void>,
    keyRoutes as unknown as (app: FastifyInstance) => Promise<void>,
    releaseRoutes as unknown as (app: FastifyInstance) => Promise<void>,
    issueRoutes as unknown as (app: FastifyInstance) => Promise<void>,
    pullRoutes as unknown as (app: FastifyInstance) => Promise<void>,
    boardRoutes as unknown as (app: FastifyInstance) => Promise<void>,
    wikiRoutes as unknown as (app: FastifyInstance) => Promise<void>,
    webhookRoutes as unknown as (app: FastifyInstance) => Promise<void>,
    notificationRoutes as unknown as (app: FastifyInstance) => Promise<void>,
    actionsRoutes as unknown as (app: FastifyInstance) => Promise<void>,
    packageApiRoutes,
    socialRoutes as unknown as (app: FastifyInstance) => Promise<void>,
  ];
  const rootModules: Array<(app: FastifyInstance) => Promise<void>> = [gitHttpRoutes, packageProtocolRoutes];
  // Registered last: the catch-all only receives what no other route handles
  if (ctx.config.server.proxy_web) rootModules.push(webProxyRoutes);
  const background: Array<() => Promise<void>> = [];
  const shutdown: Array<() => Promise<void>> = [];

  background.push(async () => ctx.services.webhooks.start());
  background.push(async () => ctx.services.actions.start());
  shutdown.push(async () => ctx.services.actions.stop());
  shutdown.push(async () => ctx.services.webhooks.stop());

  if (ctx.config.ssh.enabled) {
    let stop: (() => Promise<void>) | null = null;
    background.push(async () => {
      stop = await startSshServer(ctx);
    });
    shutdown.push(async () => {
      if (stop) await stop();
    });
  }
  if (ctx.config.cron.enabled) {
    let stop: (() => void) | null = null;
    background.push(async () => {
      stop = startScheduler(ctx);
    });
    shutdown.push(async () => stop?.());
  }
  return { extraApiModules, rootModules, background, shutdown };
}
