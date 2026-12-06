/**
 * In-process domain event bus
 *
 * - Publishers fire-and-forget; subscribers run asynchronously with errors isolated and logged
 * - Interface-based: can later be swapped for Redis Streams / BullMQ for distributed fan-out
 */
import type { DomainEvent, DomainEventType } from '@lightgit/shared';
import type { FastifyBaseLogger } from 'fastify';
import { moduleLogger } from '../lib/logger.js';

export type EventHandler<T extends DomainEvent = DomainEvent> = (event: T) => Promise<void> | void;

/** Events whose `type` can be K (works for members declaring a union of types too) */
type ByType<K extends DomainEventType> = DomainEvent extends infer E ? (E extends { type: infer T } ? (K extends T ? E & { type: K } : never) : never) : never;

export interface EventBus {
  publish(event: DomainEvent): void;
  on<K extends DomainEventType>(type: K, handler: EventHandler<ByType<K>>): void;
  onAny(handler: EventHandler): void;
  /** Wait until all queued events are processed (used by tests and graceful shutdown) */
  drain(): Promise<void>;
}

export function createEventBus(parent: FastifyBaseLogger): EventBus {
  const logger = moduleLogger(parent, 'events');
  const handlers = new Map<string, EventHandler[]>();
  const anyHandlers: EventHandler[] = [];
  const pending = new Set<Promise<void>>();

  const run = (handler: EventHandler, event: DomainEvent) => {
    const p = (async () => {
      try {
        await handler(event);
      } catch (err) {
        logger.error({ err, eventType: event.type }, 'event handler failed');
      }
    })();
    pending.add(p);
    void p.finally(() => pending.delete(p));
  };

  return {
    publish(event) {
      logger.debug({ type: event.type, repo: 'repo' in event && event.repo ? event.repo.fullName : undefined }, `event ${event.type}`);
      // Run on the next tick to avoid blocking the response
      setImmediate(() => {
        for (const h of handlers.get(event.type) ?? []) run(h, event);
        for (const h of anyHandlers) run(h, event);
      });
    },
    on(type, handler) {
      const list = handlers.get(type) ?? [];
      list.push(handler as EventHandler);
      handlers.set(type, list);
    },
    onAny(handler) {
      anyHandlers.push(handler);
    },
    async drain() {
      await new Promise((r) => setImmediate(r));
      while (pending.size > 0) {
        await Promise.allSettled(Array.from(pending));
        await new Promise((r) => setImmediate(r));
      }
    },
  };
}
