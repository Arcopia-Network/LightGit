/**
 * SMTP email delivery service powered by Nodemailer.
 *
 * Uses runtime settings (initialized from config.toml [mailer] and editable in
 * the admin console). When disabled or missing an SMTP host, operations behave
 * as silent no-ops. Errors during delivery are logged and never thrown so email
 * failures never block HTTP requests or the event bus.
 */
import nodemailer, { type Transporter } from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport/index.js';
import type { AppContext, MailerSettings } from '../context.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';
import { defaultMailerSettings } from './settings.js';

export interface NotificationEmailInput {
  to: string;
  recipientName?: string;
  kind: string;
  title: string;
  url: string;
  repoFullName?: string;
  actorName?: string;
}

export interface SendTestEmailResult {
  ok: boolean;
  skipped?: boolean;
  error?: string;
}

export type TransportFactory = (options: SMTPTransport.Options) => Transporter;

const HTML_ESCAPE_RE = /[&<>"']/g;
const HTML_ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value: string): string {
  return value.replace(HTML_ESCAPE_RE, (ch) => HTML_ENTITIES[ch] ?? ch);
}

function sanitizeHeaderText(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

export class MailerService {
  private readonly logger: AppLogger;
  private cachedSignature: string | null = null;
  private transporter: Transporter | null = null;

  constructor(
    private readonly ctx: AppContext,
    private readonly createTransport: TransportFactory = (opts) => nodemailer.createTransport(opts),
  ) {
    this.logger = moduleLogger(ctx.logger, 'mailer');
  }

  private get cfg(): MailerSettings {
    return this.ctx.settings?.mailer ?? defaultMailerSettings(this.ctx.config);
  }

  private get appName(): string {
    return this.ctx.settings?.appName || this.ctx.config.server.app_name || 'LightGit';
  }

  get isEnabled(): boolean {
    const cfg = this.cfg;
    return Boolean(cfg.enabled && cfg.host.trim());
  }

  buildUrl(urlPath: string): string {
    if (/^https?:\/\//i.test(urlPath)) return urlPath;
    const base = this.ctx.config.server.base_url.replace(/\/+$/, '');
    const suffix = urlPath.startsWith('/') ? urlPath : `/${urlPath}`;
    return `${base}${suffix}`;
  }

  private getTransporter(cfg: MailerSettings): Transporter {
    const signature = JSON.stringify({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      username: cfg.username,
      password: cfg.password,
      timeoutMs: cfg.timeoutMs,
    });
    if (this.transporter && this.cachedSignature === signature) {
      return this.transporter;
    }
    if (this.transporter && typeof this.transporter.close === 'function') {
      this.transporter.close();
    }
    const options: SMTPTransport.Options = {
      host: cfg.host.trim(),
      port: cfg.port,
      secure: cfg.secure,
      connectionTimeout: cfg.timeoutMs,
      greetingTimeout: cfg.timeoutMs,
      socketTimeout: cfg.timeoutMs,
      ...(cfg.username ? { auth: { user: cfg.username, pass: cfg.password } } : {}),
    };
    this.transporter = this.createTransport(options);
    this.cachedSignature = signature;
    return this.transporter;
  }

  private fromAddress(cfg: MailerSettings): { name: string; address: string } | string {
    const address = sanitizeHeaderText(cfg.fromAddress || 'no-reply@example.com');
    const name = sanitizeHeaderText(cfg.fromName || this.appName);
    return name ? { name, address } : address;
  }

  close(): void {
    if (this.transporter && typeof this.transporter.close === 'function') {
      this.transporter.close();
    }
    this.transporter = null;
    this.cachedSignature = null;
  }

  async sendNotificationEmail(input: NotificationEmailInput): Promise<boolean> {
    const cfg = this.cfg;
    if (!cfg.enabled || !cfg.host.trim() || !input.to.trim()) {
      return false;
    }

    const appName = this.appName;
    const directUrl = this.buildUrl(input.url);
    const repoPrefix = input.repoFullName ? `${input.repoFullName}: ` : '';
    const subject = sanitizeHeaderText(`[${appName}] ${repoPrefix}${input.title}`);

    const greeting = input.recipientName ? `Hi ${input.recipientName},` : 'Hello,';
    const textLines = [
      greeting,
      '',
      input.title,
      ...(input.repoFullName ? [`Repository: ${input.repoFullName}`] : []),
      ...(input.actorName ? [`Actor: ${input.actorName}`] : []),
      `View details: ${directUrl}`,
      '',
      `--`,
      `Sent by ${appName}`,
    ];

    const escapedAppName = escapeHtml(appName);
    const escapedGreeting = escapeHtml(greeting);
    const escapedTitle = escapeHtml(input.title);
    const escapedKind = escapeHtml(input.kind);
    const escapedUrl = escapeHtml(directUrl);
    const escapedRepo = input.repoFullName ? escapeHtml(input.repoFullName) : null;
    const escapedActor = input.actorName ? escapeHtml(input.actorName) : null;

    const html = [
      '<!doctype html>',
      '<html>',
      '<body style="margin:0;padding:24px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,sans-serif;color:#0f172a;">',
      '<div style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;">',
      `<p style="margin:0 0 12px;font-size:13px;font-weight:600;color:#6366f1;">${escapedAppName} · ${escapedKind}</p>`,
      `<p style="margin:0 0 12px;font-size:14px;color:#334155;">${escapedGreeting}</p>`,
      `<h2 style="margin:0 0 16px;font-size:18px;line-height:1.4;color:#0f172a;">${escapedTitle}</h2>`,
      escapedRepo || escapedActor
        ? `<p style="margin:0 0 16px;font-size:13px;color:#475569;">${escapedRepo ? `Repository: <strong>${escapedRepo}</strong>` : ''}${escapedRepo && escapedActor ? ' · ' : ''}${escapedActor ? `By <strong>${escapedActor}</strong>` : ''}</p>`
        : '',
      `<p style="margin:0 0 20px;"><a href="${escapedUrl}" style="display:inline-block;padding:10px 16px;background:#6366f1;color:#ffffff;text-decoration:none;border-radius:8px;font-size:14px;font-weight:600;">View on ${escapedAppName}</a></p>`,
      `<p style="margin:0;font-size:12px;color:#64748b;word-break:break-all;">Direct link: <a href="${escapedUrl}" style="color:#6366f1;">${escapedUrl}</a></p>`,
      '</div>',
      '</body>',
      '</html>',
    ]
      .filter(Boolean)
      .join('');

    try {
      await this.getTransporter(cfg).sendMail({
        from: this.fromAddress(cfg),
        to: input.to.trim(),
        subject,
        text: textLines.join('\n'),
        html,
      });
      return true;
    } catch (err) {
      this.logger.error({ err, to: input.to, kind: input.kind }, 'failed to send notification email');
      return false;
    }
  }

  async sendTestEmail(to: string): Promise<SendTestEmailResult> {
    const cfg = this.cfg;
    if (!cfg.enabled || !cfg.host.trim()) {
      this.logger.debug('skipping test email because mailer is disabled or host is empty');
      return { ok: false, skipped: true, error: 'Mailer is disabled or SMTP host is not configured' };
    }

    const appName = this.appName;
    const baseUrl = this.buildUrl('/');
    const escapedAppName = escapeHtml(appName);
    const escapedBaseUrl = escapeHtml(baseUrl);

    try {
      await this.getTransporter(cfg).sendMail({
        from: this.fromAddress(cfg),
        to: to.trim(),
        subject: sanitizeHeaderText(`[${appName}] SMTP test email`),
        text: `This is a test email from ${appName} (${baseUrl}) confirming your SMTP configuration works.`,
        html: `<p>This is a test email from <strong>${escapedAppName}</strong> (<a href="${escapedBaseUrl}">${escapedBaseUrl}</a>) confirming your SMTP configuration works.</p>`,
      });
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error({ err, to }, 'failed to send test email');
      return { ok: false, error: message };
    }
  }
}
