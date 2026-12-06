/**
 * Avatar storage, magic-byte validation, and serving helpers for users and organizations.
 */
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { FastifyRequest } from 'fastify';
import type { User } from '@lightgit/db';
import { AppError } from '@lightgit/shared';
import type { AppContext } from '../context.js';
import { assertInside, ensureDir, removePath } from '../lib/fs.js';

export const MAX_AVATAR_BYTES = 2 * 1024 * 1024;

export type AvatarExt = 'png' | 'jpg' | 'webp';

export interface AvatarFormat {
  ext: AvatarExt;
  contentType: 'image/png' | 'image/jpeg' | 'image/webp';
}

const AVATAR_TYPES: Record<AvatarExt, AvatarFormat['contentType']> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
};

const AVATAR_EXTS: readonly AvatarExt[] = ['png', 'jpg', 'webp'];

/** Detect PNG, JPEG, or WebP strictly from magic bytes (never trust client extensions or MIME types). */
export function detectAvatarFormat(buf: Buffer): AvatarFormat | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { ext: 'png', contentType: 'image/png' };
  }

  // JPEG: FF D8 FF
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', contentType: 'image/jpeg' };
  }

  // WebP: "RIFF" <4 bytes size> "WEBP"
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: 'webp', contentType: 'image/webp' };
  }

  return null;
}

function avatarFilePath(avatarsDir: string, userId: string, ext: AvatarExt): string {
  return assertInside(avatarsDir, path.join(avatarsDir, `${userId}.${ext}`));
}

export async function readAvatarMultipart(req: FastifyRequest): Promise<Buffer> {
  if (!req.isMultipart()) {
    throw AppError.badRequest('Expected multipart/form-data upload');
  }

  let part;
  try {
    part = await req.file({ limits: { fileSize: MAX_AVATAR_BYTES, files: 1 } });
  } catch (err) {
    const fe = err as { statusCode?: number; code?: string };
    if (fe.statusCode === 413 || fe.code === 'FST_REQ_FILE_TOO_LARGE') {
      throw new AppError('payload_too_large', 'Avatar file exceeds the 2MB limit');
    }
    throw AppError.badRequest('Invalid multipart upload');
  }

  if (!part) {
    throw AppError.badRequest('No avatar file was uploaded');
  }

  const chunks: Buffer[] = [];
  let total = 0;

  try {
    for await (const chunk of part.file) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_AVATAR_BYTES) {
        part.file.destroy();
        throw new AppError('payload_too_large', 'Avatar file exceeds the 2MB limit');
      }
      chunks.push(buf);
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    const fe = err as { statusCode?: number; code?: string };
    if (fe.statusCode === 413 || fe.code === 'FST_REQ_FILE_TOO_LARGE') {
      throw new AppError('payload_too_large', 'Avatar file exceeds the 2MB limit');
    }
    throw AppError.badRequest('Failed to read uploaded avatar');
  }

  if (part.file.truncated) {
    throw new AppError('payload_too_large', 'Avatar file exceeds the 2MB limit');
  }

  const buffer = Buffer.concat(chunks);
  if (buffer.length === 0) {
    throw AppError.badRequest('Uploaded avatar file is empty');
  }
  return buffer;
}

export async function saveAvatarBuffer(
  ctx: AppContext,
  target: Pick<User, 'id' | 'username'>,
  buffer: Buffer,
): Promise<{ user: User; format: AvatarFormat }> {
  if (buffer.length === 0) {
    throw AppError.badRequest('Uploaded avatar file is empty');
  }
  if (buffer.length > MAX_AVATAR_BYTES) {
    throw new AppError('payload_too_large', 'Avatar file exceeds the 2MB limit');
  }

  const format = detectAvatarFormat(buffer);
  if (!format) {
    throw AppError.unprocessable('Unsupported image format; only PNG, JPEG, and WebP are allowed');
  }

  const avatarsDir = ctx.paths.avatars;
  await ensureDir(avatarsDir);

  const destPath = avatarFilePath(avatarsDir, target.id, format.ext);
  const tmpPath = assertInside(avatarsDir, path.join(avatarsDir, `.${target.id}.${randomUUID()}.tmp`));

  await fs.writeFile(tmpPath, buffer);
  try {
    await fs.rename(tmpPath, destPath);
  } catch (err) {
    await removePath(tmpPath).catch(() => undefined);
    throw err;
  }

  await Promise.all(
    AVATAR_EXTS.filter((ext) => ext !== format.ext).map((ext) =>
      removePath(avatarFilePath(avatarsDir, target.id, ext)),
    ),
  );

  const avatarUrl = `/api/v1/avatars/${encodeURIComponent(target.username)}?v=${Date.now()}`;
  const user = await ctx.prisma.user.update({
    where: { id: target.id },
    data: { avatarUrl },
  });

  return { user, format };
}

export async function uploadAvatarFromRequest(
  ctx: AppContext,
  req: FastifyRequest,
  target: Pick<User, 'id' | 'username'>,
): Promise<{ user: User; format: AvatarFormat }> {
  const buffer = await readAvatarMultipart(req);
  return saveAvatarBuffer(ctx, target, buffer);
}

export async function deleteAvatar(
  ctx: AppContext,
  target: Pick<User, 'id' | 'username'>,
): Promise<User> {
  const avatarsDir = ctx.paths.avatars;
  await Promise.all(
    AVATAR_EXTS.map((ext) => removePath(avatarFilePath(avatarsDir, target.id, ext))),
  );
  return ctx.prisma.user.update({
    where: { id: target.id },
    data: { avatarUrl: '' },
  });
}

export async function findAvatarFile(
  avatarsDir: string,
  userId: string,
): Promise<{ filePath: string; contentType: AvatarFormat['contentType'] } | null> {
  for (const ext of AVATAR_EXTS) {
    const filePath = avatarFilePath(avatarsDir, userId, ext);
    try {
      const stat = await fs.stat(filePath);
      if (stat.isFile()) {
        return { filePath, contentType: AVATAR_TYPES[ext] };
      }
    } catch {
      // File does not exist; check next extension
    }
  }
  return null;
}
