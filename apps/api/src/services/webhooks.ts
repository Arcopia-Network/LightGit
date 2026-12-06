/**
 * Webhooks.
 *
 * - Scopes: repository hooks, organization hooks (all repos of the org) and
 *   system hooks (every repository; admin only).
 * - Domain events are mapped to webhook events (push, pull_request, issues,
 *   release, ...), filtered by the hook's event list and branch filter.
 * - Delivery runs in an in-process queue with bounded concurrency. Every
 *   attempt is stored (request headers/body, response status/headers/body,
 *   duration) and failures are retried with exponential backoff
 *   (retry_backoff * 2^attempt) up to max_retries, surviving restarts because
 *   pending retries are persisted (status "retrying" + nextRetryAt).
 * - Payloads are signed with HMAC-SHA256 over the raw body:
 *   X-LightGit-Signature-256: sha256=<hex> (plus X-Hub-Signature-256 for
 *   GitHub-compatible receivers).
 * - SSRF protection: targets resolving to private/loopback/link-local
 *   addresses are refused unless allow-listed; redirects are not followed.
 */
import { createHmac, randomUUID } from 'node:crypto';
import type { Webhook, WebhookDelivery } from '@lightgit/db';
import { globMatch, parseCsv, toWebhookEvent, type DomainEvent, type WebhookEvent } from '@lightgit/shared';
import type { AppContext } from '../context.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';
import { assertOutboundHost } from '../lib/outbound.js';
import type { RepoWithOwner } from './repos.js';

export interface DeliveryRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

export function signPayload(secret: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

export class WebhookService {
  private readonly logger: AppLogger;
  private readonly queue: string[] = [];
  private active = 0;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(private readonly ctx: AppContext) {
    this.logger = moduleLogger(ctx.logger, 'webhooks');
  }

  private get cfg() {
    return this.ctx.config.webhook;
  }

  /* ------------------------------ lifecycle ----------------------------- */

  start(): void {
    if (!this.cfg.enabled) {
      this.logger.info('webhooks are disabled');
      return;
    }
    // Retry scanner: picks up due retries (also after a restart)
    this.timer = setInterval(() => void this.scanRetries(), 5_000);
    this.timer.unref();
    void this.scanRetries();
    this.logger.info({ concurrency: this.cfg.concurrency, maxRetries: this.cfg.max_retries }, 'webhook dispatcher started');
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    const deadline = Date.now() + 5_000;
    while (this.active > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  }

  stats() {
    return { queued: this.queue.length, active: this.active, concurrency: this.cfg.concurrency };
  }

  private async scanRetries(): Promise<void> {
    // Nothing to do before /setup has connected a database
    if (this.stopped || !this.ctx.db) return;
    const due = await this.ctx.prisma.webhookDelivery
      .findMany({ where: { status: { in: ['retrying', 'pending'] }, nextRetryAt: { lte: new Date() } }, select: { id: true }, take: 100 })
      .catch(() => []);
    for (const d of due) this.enqueue(d.id);
  }

  private enqueue(deliveryId: string): void {
    if (this.queue.includes(deliveryId)) return;
    if (this.queue.length >= this.cfg.queue_size) {
      this.logger.warn({ deliveryId, queue: this.queue.length }, 'webhook queue full, delivery postponed');
      return;
    }
    this.queue.push(deliveryId);
    this.pump();
  }

  private pump(): void {
    while (!this.stopped && this.active < this.cfg.concurrency && this.queue.length) {
      const id = this.queue.shift() as string;
      this.active += 1;
      void this.attempt(id).finally(() => {
        this.active -= 1;
        this.pump();
      });
    }
  }

  /* -------------------------------- events ------------------------------ */

  /** Hooks interested in an event of a repository */
  private async hooksFor(repo: RepoWithOwner, event: WebhookEvent): Promise<Webhook[]> {
    const hooks = await this.ctx.prisma.webhook.findMany({
      where: { isActive: true, OR: [{ repoId: repo.id }, ...(repo.owner.type === 'org' ? [{ orgId: repo.ownerId, repoId: null }] : []), { repoId: null, orgId: null }] },
    });
    return hooks.filter((h) => parseCsv(h.events).includes(event) || parseCsv(h.events).includes('*'));
  }

  async onEvent(event: DomainEvent): Promise<void> {
    if (!this.cfg.enabled || !('repo' in event) || !event.repo) return;
    const name = toWebhookEvent(event.type);
    if (!name) return;
    const repo = await this.ctx.services.repos.byId(event.repo.id).catch(() => null);
    if (!repo) return;
    const hooks = await this.hooksFor(repo, name);
    if (!hooks.length) return;
    // A push with several refs produces one delivery per ref (GitHub semantics)
    const payloads = await this.ctx.services.webhookPayloads.build(event, repo);
    for (const { payload, ref } of payloads) {
      for (const hook of hooks) {
        if (ref && hook.branchFilter && !this.branchMatches(hook.branchFilter, ref)) continue;
        await this.createDelivery(hook, name, payload);
      }
    }
  }

  private branchMatches(filter: string, ref: string): boolean {
    const short = ref.replace(/^refs\/(heads|tags)\//, '');
    return filter
      .split(',')
      .map((f) => f.trim())
      .filter(Boolean)
      .some((f) => globMatch(f, short) || globMatch(f, ref));
  }

  async createDelivery(hook: Webhook, event: WebhookEvent | 'ping', payload: unknown): Promise<WebhookDelivery> {
    const body = JSON.stringify(payload);
    const deliveryId = randomUUID();
    const delivery = await this.ctx.prisma.webhookDelivery.create({
      data: { webhookId: hook.id, deliveryId, event, status: 'pending', requestBody: body, nextRetryAt: new Date() },
    });
    this.enqueue(delivery.id);
    return delivery;
  }

  /** Build the outgoing request (content type, headers, signature) */
  buildRequest(hook: Webhook, delivery: WebhookDelivery): DeliveryRequest {
    const secret = hook.secretEnc ? this.ctx.secrets.decrypt(hook.secretEnc) : '';
    let body = delivery.requestBody;
    let contentType = 'application/json';
    if (hook.contentType === 'form') {
      body = new URLSearchParams({ payload: delivery.requestBody }).toString();
      contentType = 'application/x-www-form-urlencoded';
    } else if (hook.kind === 'slack' || hook.kind === 'discord') {
      body = JSON.stringify(this.ctx.services.webhookPayloads.chatMessage(hook.kind, delivery.event, JSON.parse(delivery.requestBody)));
    }
    const headers: Record<string, string> = {
      'content-type': contentType,
      'user-agent': `LightGit-Hookshot/${'0.1.0'}`,
      [this.cfg.event_header.toLowerCase()]: delivery.event,
      [this.cfg.delivery_header.toLowerCase()]: delivery.deliveryId,
      'x-github-event': delivery.event,
      'x-github-delivery': delivery.deliveryId,
      'x-gitea-event': delivery.event,
      'x-gitea-delivery': delivery.deliveryId,
    };
    if (secret) {
      const sig = signPayload(secret, body);
      headers[this.cfg.signature_header.toLowerCase()] = sig;
      headers['x-hub-signature-256'] = sig;
      headers['x-gitea-signature'] = sig.slice('sha256='.length);
    }
    return { url: hook.url, headers, body };
  }

  async validateUrl(url: string): Promise<void> {
    const u = new URL(url);
    const scheme = u.protocol.replace(/:$/, '');
    if (!(this.cfg.allowed_schemes as string[]).includes(scheme)) throw new Error(`scheme "${scheme}" is not allowed`);
    await assertOutboundHost(u.hostname, { blockPrivate: this.cfg.block_private_address, allowedHosts: this.cfg.allowed_hosts, blockedHosts: this.cfg.blocked_hosts }, 'Webhook URL');
  }

  private async attempt(id: string): Promise<void> {
    const delivery = await this.ctx.prisma.webhookDelivery.findUnique({ where: { id }, include: { webhook: true } });
    if (!delivery || delivery.status === 'success' || delivery.status === 'failed') return;
    const hook = delivery.webhook;
    const attempt = delivery.attempt + 1;
    const started = Date.now();
    let status: number | null = null;
    let responseBody = '';
    let responseHeaders: Record<string, string> = {};
    let error = '';
    const request = this.buildRequest(hook, delivery);
    try {
      await this.validateUrl(hook.url);
      const res = await fetch(request.url, {
        method: 'POST',
        headers: request.headers,
        body: request.body,
        redirect: 'manual',
        signal: AbortSignal.timeout(this.cfg.timeout),
      });
      status = res.status;
      responseHeaders = Object.fromEntries(res.headers.entries());
      responseBody = (await res.text()).slice(0, 64 * 1024);
      if (status < 200 || status >= 300) error = `HTTP ${status}`;
    } catch (err) {
      error = err instanceof Error ? (err.cause instanceof Error ? `${err.message}: ${err.cause.message}` : err.message) : String(err);
      error = redactText(error);
    }
    const durationMs = Date.now() - started;
    const ok = !error;
    const retry = !ok && attempt <= this.cfg.max_retries;
    const nextRetryAt = retry ? new Date(Date.now() + this.cfg.retry_backoff * 2 ** (attempt - 1)) : null;
    await this.ctx.prisma.webhookDelivery.update({
      where: { id },
      data: {
        attempt,
        status: ok ? 'success' : retry ? 'retrying' : 'failed',
        requestHeadersJson: JSON.stringify(redactHeaders(request.headers)),
        responseStatus: status,
        responseHeadersJson: JSON.stringify(responseHeaders),
        responseBody,
        errorMessage: error.slice(0, 2000),
        durationMs,
        nextRetryAt,
        completedAt: ok || !retry ? new Date() : null,
      },
    });
    await this.ctx.prisma.webhook.update({ where: { id: hook.id }, data: { lastStatus: ok ? 'ok' : 'fail', lastDeliveryAt: new Date() } }).catch(() => undefined);
    const meta = { hookId: hook.id, deliveryId: delivery.deliveryId, event: delivery.event, url: redactUrl(hook.url), status, attempt, durationMs };
    if (ok) this.logger.info(meta, `webhook ${delivery.event} delivered (${status}, ${durationMs}ms)`);
    else if (retry) this.logger.warn({ ...meta, error, nextRetryAt }, `webhook ${delivery.event} failed (${error}), retry ${attempt}/${this.cfg.max_retries} at ${nextRetryAt?.toISOString()}`);
    else this.logger.error({ ...meta, error }, `webhook ${delivery.event} failed permanently after ${attempt} attempt(s): ${error}`);
  }

  /** Re-send a past delivery as a new delivery (keeps the original for history) */
  async redeliver(delivery: WebhookDelivery & { webhook: Webhook }): Promise<WebhookDelivery> {
    const copy = await this.ctx.prisma.webhookDelivery.create({
      data: { webhookId: delivery.webhookId, deliveryId: randomUUID(), event: delivery.event, status: 'pending', requestBody: delivery.requestBody, nextRetryAt: new Date() },
    });
    this.logger.info({ hookId: delivery.webhookId, original: delivery.deliveryId, deliveryId: copy.deliveryId }, 'webhook redelivery queued');
    this.enqueue(copy.id);
    return copy;
  }
}

/** Redact userinfo credentials and secret-looking query params from a webhook URL */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    for (const k of Array.from(u.searchParams.keys())) if (/token|secret|key|password/i.test(k)) u.searchParams.set(k, '***');
    return u.toString();
  } catch {
    return url;
  }
}

/**
 * Redact credentials inside any URLs embedded in free text. Library error
 * messages (undici, DNS, TLS) routinely echo the request URL, so the raw
 * error must never reach the logs or the delivery history unredacted.
 */
function redactText(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>]*/gi, (m) => {
    // Trim trailing punctuation that is sentence punctuation, not part of the URL
    const tail = m.match(/[).,.!?;:]+$/)?.[0] ?? '';
    const core = tail ? m.slice(0, -tail.length) : m;
    try {
      return redactUrl(core) + tail;
    } catch {
      return m;
    }
  });
}

function redactHeaders(h: Record<string, string>): Record<string, string> {
  const out = { ...h };
  for (const k of Object.keys(out)) if (/authorization/i.test(k)) out[k] = '***';
  return out;
}
