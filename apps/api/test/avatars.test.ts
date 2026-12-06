import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { detectAvatarFormat, MAX_AVATAR_BYTES } from '../src/services/avatars.js';
import { createTestContext, makeUserRecord } from './helpers.js';

// Minimal valid image magic headers + dummy bytes
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const WEBP_BYTES = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1');
const SVG_BYTES = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');

function buildMultipartPayload(filename: string, contentType: string, content: Buffer) {
  const boundary = '----lightgit-test-boundary';
  const header = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
    'utf8',
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    payload: Buffer.concat([header, content, footer]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

describe('detectAvatarFormat', () => {
  it('detects PNG, JPEG, and WebP from magic bytes', () => {
    expect(detectAvatarFormat(PNG_BYTES)).toEqual({ ext: 'png', contentType: 'image/png' });
    expect(detectAvatarFormat(JPEG_BYTES)).toEqual({ ext: 'jpg', contentType: 'image/jpeg' });
    expect(detectAvatarFormat(WEBP_BYTES)).toEqual({ ext: 'webp', contentType: 'image/webp' });
  });

  it('rejects SVG, HTML, RIFF non-WEBP, and empty/truncated buffers', () => {
    expect(detectAvatarFormat(SVG_BYTES)).toBeNull();
    expect(detectAvatarFormat(Buffer.from('<html><body>xss</body></html>'))).toBeNull();
    expect(detectAvatarFormat(Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1'))).toBeNull();
    expect(detectAvatarFormat(Buffer.alloc(0))).toBeNull();
    expect(detectAvatarFormat(Buffer.from([0x89, 0x50]))).toBeNull();
  });
});

describe('Avatar upload, serving, and deletion API', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
  });

  it('uploads, overwrites, serves, and deletes user avatars with SVG fallback', async () => {
    const alice = makeUserRecord({ id: 'u_alice', username: 'alice' });
    const env = createTestContext({
      tokens: {
        'tok-write': { userId: alice.id, scopes: ['user:write'] },
        'tok-readonly': { userId: alice.id, scopes: ['user:read'] },
      },
    });
    cleanups.push(env.cleanup);
    env.db.users.set(alice.id, alice);

    const app = await buildApp(env.ctx);
    cleanups.push(() => void app.close());

    // 1. Default identicon SVG when no custom avatar exists
    const initialRes = await app.inject({ method: 'GET', url: '/api/v1/avatars/alice' });
    expect(initialRes.statusCode).toBe(200);
    expect(initialRes.headers['content-type']).toContain('image/svg+xml');
    expect(initialRes.headers['cache-control']).toBe('public, max-age=86400');
    expect(initialRes.body).toContain('<svg');

    // 2. Auth and scope checks
    const unauth = await app.inject({ method: 'POST', url: '/api/v1/user/avatar' });
    expect(unauth.statusCode).toBe(401);

    const wrongScope = await app.inject({
      method: 'POST',
      url: '/api/v1/user/avatar',
      headers: { authorization: 'Bearer tok-readonly', ...(() => { const m = buildMultipartPayload('a.png', 'image/png', PNG_BYTES); return { 'content-type': m.contentType }; })() },
      payload: buildMultipartPayload('a.png', 'image/png', PNG_BYTES).payload,
    });
    expect(wrongScope.statusCode).toBe(403);

    // 3. Rejects SVG even with image/png filename/mimetype
    const svgUpload = buildMultipartPayload('fake.png', 'image/png', SVG_BYTES);
    const svgRes = await app.inject({
      method: 'POST',
      url: '/api/v1/user/avatar',
      headers: { authorization: 'Bearer tok-write', 'content-type': svgUpload.contentType },
      payload: svgUpload.payload,
    });
    expect(svgRes.statusCode).toBe(422);

    // 4. Rejects files exceeding 2MB
    const tooLarge = Buffer.concat([PNG_BYTES, Buffer.alloc(MAX_AVATAR_BYTES + 100)]);
    const bigUpload = buildMultipartPayload('big.png', 'image/png', tooLarge);
    const bigRes = await app.inject({
      method: 'POST',
      url: '/api/v1/user/avatar',
      headers: { authorization: 'Bearer tok-write', 'content-type': bigUpload.contentType },
      payload: bigUpload.payload,
    });
    expect(bigRes.statusCode).toBe(413);

    // 5. Upload PNG succeeds, saves <userId>.png, updates avatarUrl, logs audit
    const pngUpload = buildMultipartPayload('avatar.png', 'image/png', PNG_BYTES);
    const pngRes = await app.inject({
      method: 'POST',
      url: '/api/v1/user/avatar',
      headers: { authorization: 'Bearer tok-write', 'content-type': pngUpload.contentType },
      payload: pngUpload.payload,
    });
    expect(pngRes.statusCode).toBe(200);
    const pngBody = pngRes.json() as { avatarUrl: string };
    expect(pngBody.avatarUrl).toMatch(/^\/api\/v1\/avatars\/alice\?v=\d+$/);
    expect(existsSync(path.join(env.ctx.paths.avatars, 'u_alice.png'))).toBe(true);

    // 6. GET returns streamed PNG with nosniff + cache headers
    const getPng = await app.inject({ method: 'GET', url: '/api/v1/avatars/alice' });
    expect(getPng.statusCode).toBe(200);
    expect(getPng.headers['content-type']).toBe('image/png');
    expect(getPng.headers['x-content-type-options']).toBe('nosniff');
    expect(getPng.headers['cache-control']).toBe('public, max-age=86400');
    expect(getPng.rawPayload).toEqual(PNG_BYTES);

    // 7. Overwrite with JPEG cleans up old .png file
    const jpgUpload = buildMultipartPayload('avatar.jpg', 'image/jpeg', JPEG_BYTES);
    const jpgRes = await app.inject({
      method: 'POST',
      url: '/api/v1/user/avatar',
      headers: { authorization: 'Bearer tok-write', 'content-type': jpgUpload.contentType },
      payload: jpgUpload.payload,
    });
    expect(jpgRes.statusCode).toBe(200);
    expect(existsSync(path.join(env.ctx.paths.avatars, 'u_alice.png'))).toBe(false);
    expect(existsSync(path.join(env.ctx.paths.avatars, 'u_alice.jpg'))).toBe(true);

    const getJpg = await app.inject({ method: 'GET', url: '/api/v1/avatars/alice' });
    expect(getJpg.headers['content-type']).toBe('image/jpeg');
    expect(getJpg.rawPayload).toEqual(JPEG_BYTES);

    // 8. Delete resets avatarUrl to "" (serialized as fallback URL) and removes disk file
    const delRes = await app.inject({
      method: 'DELETE',
      url: '/api/v1/user/avatar',
      headers: { authorization: 'Bearer tok-write' },
    });
    expect(delRes.statusCode).toBe(200);
    expect((delRes.json() as { avatarUrl: string }).avatarUrl).toBe('/api/v1/avatars/alice');
    expect(env.db.users.get(alice.id)?.avatarUrl).toBe('');
    expect(readdirSync(env.ctx.paths.avatars)).toEqual([]);

    // 9. GET falls back to SVG identicon again
    const fallbackRes = await app.inject({ method: 'GET', url: '/api/v1/avatars/alice' });
    expect(fallbackRes.statusCode).toBe(200);
    expect(fallbackRes.headers['content-type']).toContain('image/svg+xml');
    expect(env.db.auditLogs.some((a) => a.action === 'user.avatar_update')).toBe(true);
    expect(env.db.auditLogs.some((a) => a.action === 'user.avatar_delete')).toBe(true);
  });

  it('requires org owner role for organization avatar upload and delete', async () => {
    const owner = makeUserRecord({ id: 'u_owner', username: 'owner' });
    const adminMember = makeUserRecord({ id: 'u_admin', username: 'orgadmin' });
    const org = makeUserRecord({ id: 'org_acme', type: 'org', username: 'acme' });

    const env = createTestContext({
      tokens: {
        'tok-owner': { userId: owner.id, scopes: ['org:admin'] },
        'tok-member-admin': { userId: adminMember.id, scopes: ['org:admin'] },
      },
    });
    cleanups.push(env.cleanup);
    env.db.users.set(owner.id, owner);
    env.db.users.set(adminMember.id, adminMember);
    env.db.users.set(org.id, org);
    env.db.orgMembers.push({ orgId: org.id, userId: owner.id, role: 'owner' });
    env.db.orgMembers.push({ orgId: org.id, userId: adminMember.id, role: 'admin' });

    const app = await buildApp(env.ctx);
    cleanups.push(() => void app.close());

    // Org admin (not owner) cannot upload or delete org avatar
    const webpUpload = buildMultipartPayload('logo.webp', 'image/webp', WEBP_BYTES);
    const denied = await app.inject({
      method: 'POST',
      url: '/api/v1/orgs/acme/avatar',
      headers: { authorization: 'Bearer tok-member-admin', 'content-type': webpUpload.contentType },
      payload: webpUpload.payload,
    });
    expect(denied.statusCode).toBe(403);

    const deniedDel = await app.inject({
      method: 'DELETE',
      url: '/api/v1/orgs/acme/avatar',
      headers: { authorization: 'Bearer tok-member-admin' },
    });
    expect(deniedDel.statusCode).toBe(403);

    // Org owner can upload WebP and serve it
    const okUpload = await app.inject({
      method: 'POST',
      url: '/api/v1/orgs/acme/avatar',
      headers: { authorization: 'Bearer tok-owner', 'content-type': webpUpload.contentType },
      payload: webpUpload.payload,
    });
    expect(okUpload.statusCode).toBe(200);
    expect((okUpload.json() as { avatarUrl: string }).avatarUrl).toMatch(/^\/api\/v1\/avatars\/acme\?v=\d+$/);

    const getOrg = await app.inject({ method: 'GET', url: '/api/v1/avatars/acme' });
    expect(getOrg.statusCode).toBe(200);
    expect(getOrg.headers['content-type']).toBe('image/webp');
    expect(getOrg.rawPayload).toEqual(WEBP_BYTES);

    // Org owner can delete
    const okDel = await app.inject({
      method: 'DELETE',
      url: '/api/v1/orgs/acme/avatar',
      headers: { authorization: 'Bearer tok-owner' },
    });
    expect(okDel.statusCode).toBe(200);
    expect(env.db.users.get(org.id)?.avatarUrl).toBe('');
    expect(env.db.auditLogs.some((a) => a.action === 'org.avatar_update')).toBe(true);
    expect(env.db.auditLogs.some((a) => a.action === 'org.avatar_delete')).toBe(true);
  });
});
