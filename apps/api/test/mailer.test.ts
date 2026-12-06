import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Transporter } from 'nodemailer';
import { buildApp } from '../src/app.js';
import { escapeHtml } from '../src/services/mailer.js';
import { createTestContext, makeUserRecord } from './helpers.js';

function createMockTransport(impl?: (mail: Record<string, unknown>) => Promise<unknown>) {
  const sent: Array<Record<string, unknown>> = [];
  const sendMail = vi.fn(async (mail: Record<string, unknown>) => {
    if (impl) return impl(mail);
    sent.push(mail);
    return { messageId: 'msg-1' };
  });
  const close = vi.fn();
  const factory = vi.fn(() => ({ sendMail, close }) as unknown as Transporter);
  return { sent, sendMail, close, factory };
}

describe('MailerService', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
  });

  it('acts as a silent no-op when disabled or host is missing', async () => {
    const mock = createMockTransport();
    const env = createTestContext({
      configOverrides: {
        mailer: {
          enabled: false,
          host: '',
          port: 587,
          secure: false,
          username: '',
          password: '',
          from_name: 'LightGit',
          from_address: 'no-reply@example.com',
          timeout: 5000,
        },
      },
      transportFactory: mock.factory,
    });
    cleanups.push(env.cleanup);

    expect(env.ctx.services.mailer.isEnabled).toBe(false);
    const notifResult = await env.ctx.services.mailer.sendNotificationEmail({
      to: 'alice@example.com',
      kind: 'issue',
      title: 'Test issue',
      url: '/alice/demo/issues/1',
    });
    expect(notifResult).toBe(false);

    const testResult = await env.ctx.services.mailer.sendTestEmail('alice@example.com');
    expect(testResult.ok).toBe(false);
    expect(testResult.skipped).toBe(true);
    expect(mock.factory).not.toHaveBeenCalled();
    expect(mock.sendMail).not.toHaveBeenCalled();
  });

  it('escapes HTML strictly and includes base_url + url direct links', async () => {
    const mock = createMockTransport();
    const env = createTestContext({
      configOverrides: {
        mailer: {
          enabled: true,
          host: 'smtp.example.com',
          port: 587,
          secure: false,
          username: 'smtp-user',
          password: 'smtp-password',
          from_name: 'LightGit CI',
          from_address: 'noreply@git.example.com',
          timeout: 15_000,
        },
      },
      transportFactory: mock.factory,
    });
    cleanups.push(env.cleanup);

    expect(escapeHtml(`<script>alert("x" & 'y')</script>`)).toBe(
      '&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;',
    );

    const ok = await env.ctx.services.mailer.sendNotificationEmail({
      to: 'bob@example.com',
      recipientName: '<b>Bob</b>',
      kind: 'issue',
      title: 'Fix <img src=x onerror=alert(1)> & "quotes"',
      url: '/alice/demo/issues/42',
      repoFullName: 'alice/<repo>',
      actorName: 'evil"actor',
    });

    expect(ok).toBe(true);
    expect(mock.sendMail).toHaveBeenCalledTimes(1);
    const mail = mock.sent[0]!;
    expect(mail.to).toBe('bob@example.com');
    expect(mail.from).toEqual({ name: 'LightGit CI', address: 'noreply@git.example.com' });
    expect(mail.text).toContain('http://localhost:3000/alice/demo/issues/42');
    expect(String(mail.html)).toContain('http://localhost:3000/alice/demo/issues/42');
    expect(String(mail.html)).not.toContain('<img src=x');
    expect(String(mail.html)).not.toContain('<b>Bob</b>');
    expect(String(mail.html)).not.toContain('<repo>');
    expect(String(mail.html)).toContain('&lt;img src=x onerror=alert(1)&gt; &amp; &quot;quotes&quot;');
    expect(String(mail.html)).toContain('&lt;b&gt;Bob&lt;/b&gt;');
  });

  it('catches SMTP errors and never throws on sendNotificationEmail or sendTestEmail', async () => {
    const mock = createMockTransport(async () => {
      throw new Error('ECONNREFUSED smtp.example.com:587');
    });
    const env = createTestContext({
      configOverrides: {
        mailer: {
          enabled: true,
          host: 'smtp.example.com',
          port: 587,
          secure: false,
          username: '',
          password: '',
          from_name: 'LightGit',
          from_address: 'no-reply@example.com',
          timeout: 5000,
        },
      },
      transportFactory: mock.factory,
    });
    cleanups.push(env.cleanup);

    await expect(
      env.ctx.services.mailer.sendNotificationEmail({
        to: 'alice@example.com',
        kind: 'pull',
        title: 'PR #1',
        url: '/alice/demo/pulls/1',
      }),
    ).resolves.toBe(false);

    const res = await env.ctx.services.mailer.sendTestEmail('alice@example.com');
    expect(res).toEqual({ ok: false, error: 'ECONNREFUSED smtp.example.com:587' });
  });

  it('sends notification emails only to verified users with emailNotifications enabled', async () => {
    const mock = createMockTransport();
    const env = createTestContext({
      configOverrides: {
        mailer: {
          enabled: true,
          host: 'smtp.example.com',
          port: 587,
          secure: false,
          username: '',
          password: '',
          from_name: 'LightGit',
          from_address: 'no-reply@example.com',
          timeout: 5000,
        },
      },
      transportFactory: mock.factory,
    });
    cleanups.push(env.cleanup);

    const eligible = makeUserRecord({ id: 'u1', username: 'u1', email: 'u1@example.com', emailVerified: true, emailNotifications: true });
    const unverified = makeUserRecord({ id: 'u2', username: 'u2', email: 'u2@example.com', emailVerified: false, emailNotifications: true });
    const optedOut = makeUserRecord({ id: 'u3', username: 'u3', email: 'u3@example.com', emailVerified: true, emailNotifications: false });
    const noEmail = makeUserRecord({ id: 'u4', username: 'u4', email: null, emailVerified: true, emailNotifications: true });
    const actor = makeUserRecord({ id: 'u_actor', username: 'actor' });

    for (const u of [eligible, unverified, optedOut, noEmail, actor]) env.db.users.set(u.id, u);
    env.db.repos.set('r1', { id: 'r1', ownerName: 'actor', name: 'project' });

    await Promise.all([
      env.ctx.services.notifications.upsert(eligible.id, { repoId: 'r1', issueId: 'i1', kind: 'issue', title: 'Issue 1', url: '/actor/project/issues/1', actorId: actor.id }),
      env.ctx.services.notifications.upsert(unverified.id, { repoId: 'r1', issueId: 'i1', kind: 'issue', title: 'Issue 1', url: '/actor/project/issues/1', actorId: actor.id }),
      env.ctx.services.notifications.upsert(optedOut.id, { repoId: 'r1', issueId: 'i1', kind: 'issue', title: 'Issue 1', url: '/actor/project/issues/1', actorId: actor.id }),
      env.ctx.services.notifications.upsert(noEmail.id, { repoId: 'r1', issueId: 'i1', kind: 'issue', title: 'Issue 1', url: '/actor/project/issues/1', actorId: actor.id }),
    ]);

    // Allow async fire-and-forget email dispatch to settle
    await new Promise((r) => setTimeout(r, 30));

    expect(mock.sent).toHaveLength(1);
    expect(mock.sent[0]?.to).toBe('u1@example.com');
    expect(mock.sent[0]?.subject).toContain('actor/project');
  });

  it('supports configuring mailer via admin settings API and sending test emails', async () => {
    const mock = createMockTransport();
    const admin = makeUserRecord({ id: 'u_admin', username: 'admin', isAdmin: true });
    const user = makeUserRecord({ id: 'u_user', username: 'user', isAdmin: false });
    const env = createTestContext({
      transportFactory: mock.factory,
      tokens: {
        'tok-admin': { userId: admin.id, scopes: ['admin:site'] },
        'tok-user': { userId: user.id, scopes: ['user:write'] },
      },
    });
    cleanups.push(env.cleanup);
    env.db.users.set(admin.id, admin);
    env.db.users.set(user.id, user);

    const app = await buildApp(env.ctx);
    cleanups.push(() => void app.close());

    // Non-admin rejected
    const forbidden = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/mailer/test',
      headers: { authorization: 'Bearer tok-user' },
      payload: { to: 'test@example.com' },
    });
    expect(forbidden.statusCode).toBe(403);

    // Test rejected while disabled
    const disabledTest = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/mailer/test',
      headers: { authorization: 'Bearer tok-admin' },
      payload: { to: 'test@example.com' },
    });
    expect(disabledTest.statusCode).toBe(422);

    // Validation rejects enabling without host
    const missingHost = await app.inject({
      method: 'PATCH',
      url: '/api/v1/admin/settings',
      headers: { authorization: 'Bearer tok-admin' },
      payload: { mailer: { enabled: true, host: '' } },
    });
    expect(missingHost.statusCode).toBe(422);

    // Save valid mailer config
    const patchRes = await app.inject({
      method: 'PATCH',
      url: '/api/v1/admin/settings',
      headers: { authorization: 'Bearer tok-admin' },
      payload: {
        mailer: {
          enabled: true,
          host: 'smtp.mail.local',
          port: 465,
          secure: true,
          username: 'mailer',
          password: 'super-secret-password',
          fromName: 'LightGit Admin',
          fromAddress: 'noreply@mail.local',
          timeoutMs: 10000,
        },
      },
    });
    expect(patchRes.statusCode).toBe(200);
    const patched = patchRes.json() as { mailer: { hasPassword: boolean; password?: string; host: string } };
    expect(patched.mailer.host).toBe('smtp.mail.local');
    expect(patched.mailer.hasPassword).toBe(true);
    expect(patched.mailer.password).toBeUndefined();

    // Persisted DB password is encrypted, not plaintext
    const persisted = env.db.systemSettings.get('runtime')?.valueJson ?? '';
    expect(persisted).not.toContain('super-secret-password');
    expect(persisted).toContain('v1.');

    // Send test email works with saved config
    const testRes = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/mailer/test',
      headers: { authorization: 'Bearer tok-admin' },
      payload: { to: 'admin@mail.local' },
    });
    expect(testRes.statusCode).toBe(200);
    expect(testRes.json()).toEqual({ ok: true });
    expect(mock.sent).toHaveLength(1);
    expect(mock.sent[0]?.to).toBe('admin@mail.local');
  });
});
