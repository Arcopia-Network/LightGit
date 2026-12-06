/**
 * Git LFS object storage and locks.
 *
 * Objects are content-addressed under <lfs.path>/<oid[0:2]>/<oid[2:4]>/<oid>
 * and shared across repositories; `LfsObject` rows record which repository
 * may access which object (an upload to repo A never grants repo B access).
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform, type Readable } from 'node:stream';
import type { LfsLock, User } from '@lightgit/db';
import { AppError } from '@lightgit/shared';
import type { AppContext } from '../context.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';

export const OID_RE = /^[0-9a-f]{64}$/;

export class LfsService {
  private readonly logger: AppLogger;

  constructor(private readonly ctx: AppContext) {
    this.logger = moduleLogger(ctx.logger, 'lfs');
  }

  objectPath(oid: string): string {
    if (!OID_RE.test(oid)) throw AppError.badRequest('Invalid LFS object id');
    return path.join(this.ctx.paths.lfs, oid.slice(0, 2), oid.slice(2, 4), oid);
  }

  async fileSize(oid: string): Promise<number | null> {
    try {
      return (await stat(this.objectPath(oid))).size;
    } catch {
      return null;
    }
  }

  async hasObject(repoId: string, oid: string): Promise<{ size: number } | null> {
    const row = await this.ctx.prisma.lfsObject.findUnique({ where: { repoId_oid: { repoId, oid } } });
    if (!row) return null;
    const size = await this.fileSize(oid);
    if (size === null) return null;
    return { size };
  }

  /**
   * Store an uploaded object. The stream is hashed while writing; the object is
   * only committed when both size and sha256 match the announced values.
   */
  async upload(repoId: string, oid: string, expectedSize: number, body: Readable): Promise<void> {
    const max = this.ctx.config.lfs.max_file_size;
    if (expectedSize > max) throw new AppError('payload_too_large', `LFS object exceeds the maximum size of ${max} bytes`);
    const finalPath = this.objectPath(oid);
    if ((await this.fileSize(oid)) === expectedSize) {
      // Content-addressed: already stored (possibly by another repo); just link it
      await this.link(repoId, oid, expectedSize);
      body.resume();
      return;
    }
    await mkdir(path.dirname(finalPath), { recursive: true });
    const tmp = `${finalPath}.${randomUUID()}.tmp`;
    const hash = createHash('sha256');
    let size = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        size += chunk.length;
        if (size > max || size > expectedSize) {
          cb(new AppError('payload_too_large', 'LFS object is larger than announced'));
          return;
        }
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    try {
      await pipeline(body, meter, createWriteStream(tmp, { flags: 'wx' }));
      const digest = hash.digest('hex');
      if (size !== expectedSize) throw AppError.unprocessable(`LFS object size mismatch: expected ${expectedSize}, got ${size}`);
      if (digest !== oid) throw AppError.unprocessable('LFS object hash does not match its oid');
      await rename(tmp, finalPath);
    } catch (err) {
      await rm(tmp, { force: true });
      this.logger.warn({ repoId, oid, error: (err as Error).message }, 'LFS upload rejected');
      throw err;
    }
    await this.link(repoId, oid, size);
    this.logger.info({ repoId, oid, size }, 'LFS object stored');
  }

  private async link(repoId: string, oid: string, size: number): Promise<void> {
    await this.ctx.prisma.lfsObject.upsert({
      where: { repoId_oid: { repoId, oid } },
      create: { repoId, oid, size: BigInt(size), storagePath: path.relative(this.ctx.paths.lfs, this.objectPath(oid)) },
      update: {},
    });
    await this.refreshRepoSize(repoId);
  }

  async refreshRepoSize(repoId: string): Promise<void> {
    const agg = await this.ctx.prisma.lfsObject.aggregate({ where: { repoId }, _sum: { size: true } });
    await this.ctx.prisma.repository.update({ where: { id: repoId }, data: { lfsSizeBytes: agg._sum.size ?? BigInt(0) } });
  }

  download(oid: string, range?: { start: number; end: number }): Readable {
    return createReadStream(this.objectPath(oid), range ? { start: range.start, end: range.end } : {});
  }

  /** Copy LFS access rights to a fork (objects are shared on disk) */
  async copyToFork(fromRepoId: string, toRepoId: string): Promise<number> {
    const rows = await this.ctx.prisma.lfsObject.findMany({ where: { repoId: fromRepoId } });
    for (const r of rows) {
      await this.ctx.prisma.lfsObject.upsert({
        where: { repoId_oid: { repoId: toRepoId, oid: r.oid } },
        create: { repoId: toRepoId, oid: r.oid, size: r.size, storagePath: r.storagePath },
        update: {},
      });
    }
    if (rows.length) await this.refreshRepoSize(toRepoId);
    return rows.length;
  }

  /** Remove rows for a deleted repo and delete objects nobody references anymore */
  async cleanupRepo(repoId: string): Promise<void> {
    const rows = await this.ctx.prisma.lfsObject.findMany({ where: { repoId }, select: { oid: true } });
    await this.ctx.prisma.lfsObject.deleteMany({ where: { repoId } });
    let removed = 0;
    for (const { oid } of rows) {
      const stillUsed = await this.ctx.prisma.lfsObject.count({ where: { oid } });
      if (stillUsed === 0) {
        await rm(this.objectPath(oid), { force: true });
        removed += 1;
      }
    }
    if (rows.length) this.logger.info({ repoId, objects: rows.length, removed }, 'LFS objects cleaned up');
  }

  /* -------------------------------- locks --------------------------------- */

  serializeLock(lock: LfsLock & { owner?: Pick<User, 'username'> | null }) {
    return {
      id: lock.id,
      path: lock.path,
      locked_at: lock.createdAt.toISOString(),
      owner: { name: lock.owner?.username ?? 'unknown' },
    };
  }

  async createLock(repoId: string, filePath: string, user: User) {
    const normalized = filePath.replace(/^\/+/, '');
    if (!normalized || normalized.split('/').some((p) => p === '..')) throw AppError.badRequest('Invalid lock path');
    const existing = await this.ctx.prisma.lfsLock.findUnique({ where: { repoId_path: { repoId, path: normalized } } });
    if (existing) {
      const owner = await this.ctx.prisma.user.findUnique({ where: { id: existing.ownerId }, select: { username: true } });
      return { conflict: true as const, lock: this.serializeLock({ ...existing, owner }) };
    }
    const lock = await this.ctx.prisma.lfsLock.create({ data: { repoId, path: normalized, ownerId: user.id } });
    this.logger.info({ repoId, path: normalized, user: user.username }, 'LFS lock created');
    return { conflict: false as const, lock: this.serializeLock({ ...lock, owner: user }) };
  }

  async listLocks(repoId: string, filter: { path?: string | undefined; id?: string | undefined; cursor?: string | undefined; limit?: number | undefined }) {
    const limit = Math.min(Math.max(filter.limit ?? 100, 1), 1000);
    const rows = await this.ctx.prisma.lfsLock.findMany({
      where: { repoId, ...(filter.path ? { path: filter.path } : {}), ...(filter.id ? { id: filter.id } : {}), ...(filter.cursor ? { id: { gt: filter.cursor } } : {}) },
      orderBy: { id: 'asc' },
      take: limit + 1,
    });
    const owners = new Map(
      (await this.ctx.prisma.user.findMany({ where: { id: { in: rows.map((r) => r.ownerId) } }, select: { id: true, username: true } })).map((u) => [u.id, u]),
    );
    const page = rows.slice(0, limit);
    return {
      locks: page.map((l) => this.serializeLock({ ...l, owner: owners.get(l.ownerId) ?? null })),
      next_cursor: rows.length > limit ? page[page.length - 1]?.id ?? '' : '',
      ownerIds: page.map((l) => l.ownerId),
    };
  }

  async unlock(repoId: string, id: string, user: User, force: boolean, canForce: boolean) {
    const lock = await this.ctx.prisma.lfsLock.findFirst({ where: { id, repoId } });
    if (!lock) throw AppError.notFound('Lock not found');
    if (lock.ownerId !== user.id) {
      if (!force) throw AppError.forbidden('You do not own this lock (use --force)');
      if (!canForce) throw AppError.forbidden('Only repository administrators can force-unlock');
    }
    await this.ctx.prisma.lfsLock.delete({ where: { id } });
    this.logger.info({ repoId, path: lock.path, user: user.username, forced: lock.ownerId !== user.id }, 'LFS lock released');
    const owner = await this.ctx.prisma.user.findUnique({ where: { id: lock.ownerId }, select: { username: true } });
    return this.serializeLock({ ...lock, owner });
  }
}
