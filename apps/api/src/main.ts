/**
 * LightGit API process entry point
 */
import { ConfigError } from '@lightgit/config';
import { buildApp } from './app.js';
import { createContext } from './bootstrap.js';
import { registerModules } from './modules/index.js';
import { bootstrapLogger, moduleLogger, type AppLogger } from './lib/logger.js';
import type { AppContext } from './context.js';

const VERSION = '0.1.0';

function installProcessHandlers(logger: AppLogger): void {
  process.on('unhandledRejection', (reason) => {
    logger.error({ err: reason }, 'unhandled promise rejection');
  });
  process.on('uncaughtException', (err) => {
    logger.fatal({ err }, 'uncaught exception, exiting');
    // Give the transport a moment to flush
    setTimeout(() => process.exit(1), 200).unref();
  });
  process.on('warning', (w) => logger.warn({ name: w.name }, w.message));
}

async function main(): Promise<void> {
  const early = bootstrapLogger();
  early.info({ version: VERSION, node: process.version }, `starting LightGit ${VERSION}`);

  let ctx: AppContext;
  try {
    ctx = await createContext();
  } catch (err) {
    if (err instanceof ConfigError) {
      early.fatal({ issues: err.issues }, err.message);
    } else {
      early.fatal({ err }, 'startup failed');
    }
    setTimeout(() => process.exit(1), 200);
    return;
  }

  const log = moduleLogger(ctx.logger, 'boot');
  installProcessHandlers(ctx.logger);

  const modules = await registerModules(ctx);
  const app = await buildApp(ctx, modules);

  const { host, port } = ctx.config.server;
  // Fastify logs one "Server listening" line per network interface; raise the level
  // while binding and log a single summary line instead
  const level = app.log.level;
  app.log.level = 'warn';
  try {
    await app.listen({ host, port });
  } finally {
    app.log.level = level;
  }
  log.info(
    { host, port, baseUrl: ctx.config.server.base_url, database: ctx.db?.type ?? null, setupRequired: ctx.services.setup.isRequired },
    `HTTP server listening on http://${host}:${port}`,
  );
  log.info(`API docs: ${ctx.config.server.base_url}/api/docs`);

  for (const start of modules.background ?? []) await start();
  log.info({ startupMs: Date.now() - ctx.startedAt.getTime() }, 'LightGit is ready');

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    log.info({ signal }, `received ${signal}, shutting down`);
    const timer = setTimeout(() => {
      log.error({ timeoutMs: ctx.config.server.shutdown_timeout }, 'graceful shutdown timed out, forcing exit');
      process.exit(1);
    }, ctx.config.server.shutdown_timeout);
    timer.unref();
    try {
      for (const stop of modules.shutdown ?? []) await stop();
      await app.close();
      log.info('HTTP server closed');
      await ctx.events.drain();
      await ctx.prisma.$disconnect();
      log.info('shutdown complete');
    } catch (err) {
      log.error({ err }, 'error during shutdown');
    } finally {
      setTimeout(() => process.exit(0), 100);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

void main();
