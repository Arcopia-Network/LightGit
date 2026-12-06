/**
 * Package registry.
 *
 * Storage is content-addressed (sha256) under <storage.package_dir>/blobs, so
 * identical files are stored once. Package metadata lives in
 * packages / package_versions / package_files.
 *
 * Each package type is an adapter that maps its native protocol onto the
 * common model:
 *   generic  PUT/GET  /api/packages/<owner>/generic/<name>/<version>/<file>
 *   npm      npm registry API under /api/packages/<owner>/npm/ (publish,
 *            install, dist-tags, whoami, unpublish)
 * New registries (docker, pypi, maven) plug in as additional route modules
 * that use the same service.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import type { Package, PackageFile, PackageVersion, User } from '@lightgit/db';
import { AppError, AUDIT_ACTIONS, type AuthSubject, type PackageType } from '@lightgit/shared';
import type { AppContext } from '../context.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';
import { toEventRepo } from './repos.js';

export interface StoredBlob {
  storagePath: string;
  size: number;
  sha256: string;
  sha512: string;
}

export class PackageService {
  private readonly logger: AppLogger;

  constructor(private readonly ctx: AppContext) {
    this.logger = moduleLogger(ctx.logger, 'packages');
  }

  enabled(type: PackageType): boolean {
    return this.ctx.config.packages.enabled && (this.ctx.config.packages.enabled_types as string[]).includes(type);
  }

  /* -------------------------------- access ------------------------------- */

  /**
   * Read: public packages for everyone; private ones for members of the owner
   * (or readers of the linked repository). Write: the owner user, org members
   * with admin role or write access to the linked repository, with a
   * package:write scope for tokens.
   */
  async canRead(subject: AuthSubject, owner: User, pkg: Package | null): Promise<boolean> {
    if (pkg && !pkg.isPrivate && owner.visibility !== 'private') return true;
    return this.canWrite(subject, owner, pkg, 'read');
  }

  async canWrite(subject: AuthSubject, owner: User, pkg: Package | null, level: 'read' | 'write' = 'write'): Promise<boolean> {
    if (subject.kind === 'anonymous' || subject.kind === 'deployKey' || subject.kind === 'runner') return false;
    if (subject.kind === 'token') {
      const scopes = new Set<string>(subject.scopes);
      const needed = level === 'write' ? ['package:write', 'admin:site'] : ['package:read', 'package:write', 'admin:site'];
      if (!needed.some((s) => scopes.has(s))) return false;
    }
    if (subject.isAdmin) return true;
    if (owner.type === 'user') return owner.id === subject.userId;
    const role = await this.ctx.services.perms.orgRole(owner.id, subject.userId);
    if (role === 'owner' || role === 'admin') return true;
    if (role && level === 'read') return true;
    if (pkg?.repoId) {
      const repo = await this.ctx.services.repos.byId(pkg.repoId).catch(() => null);
      if (repo) {
        const perm = await this.ctx.services.perms.repoPermission(subject, repo);
        return ['write', 'admin', 'owner'].includes(perm.units.packages) || (level === 'read' && perm.units.packages !== 'none');
      }
    }
    if (role && level === 'write') {
      // Org members with write access to any team may publish
      const team = await this.ctx.prisma.team.findFirst({ where: { orgId: owner.id, members: { some: { userId: subject.userId } }, permission: { in: ['write', 'admin', 'owner'] } } });
      return Boolean(team);
    }
    return false;
  }

  /* --------------------------------- blobs ------------------------------- */

  private blobPath(sha256: string): string {
    return path.join(this.ctx.paths.packages, 'blobs', sha256.slice(0, 2), sha256.slice(2, 4), sha256);
  }

  /** Stream into the content-addressed store, enforcing the size limit */
  async storeBlob(body: Readable, expected?: { sha256?: string; sha1?: string; sha512?: string; size?: number }): Promise<StoredBlob> {
    const tmpDir = path.join(this.ctx.paths.packages, 'tmp');
    await mkdir(tmpDir, { recursive: true });
    const tmp = path.join(tmpDir, randomUUID());
    const h256 = createHash('sha256');
    const h512 = createHash('sha512');
    const h1 = createHash('sha1');
    const max = this.ctx.config.packages.max_file_size;
    let size = 0;
    try {
      await pipeline(
        body,
        new Transform({
          transform(chunk: Buffer, _e, cb) {
            size += chunk.length;
            if (size > max) return cb(new AppError('payload_too_large', `Package file exceeds the maximum size of ${max} bytes`));
            h256.update(chunk);
            h512.update(chunk);
            h1.update(chunk);
            cb(null, chunk);
          },
        }),
        createWriteStream(tmp),
      );
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
    const sha256 = h256.digest('hex');
    const sha512 = h512.digest('base64');
    const sha1 = h1.digest('hex');
    if ((expected?.sha256 && expected.sha256 !== sha256) || (expected?.sha1 && expected.sha1 !== sha1) || (expected?.sha512 && expected.sha512 !== sha512) || (expected?.size !== undefined && expected.size !== size)) {
      await rm(tmp, { force: true });
      throw AppError.unprocessable('Uploaded file does not match its declared checksum or size');
    }
    const quota = this.ctx.config.packages.quota;
    if (quota > 0) {
      const used = await this.ctx.prisma.packageFile.aggregate({ _sum: { size: true } });
      if (Number(used._sum.size ?? 0) + size > quota) {
        await rm(tmp, { force: true });
        throw new AppError('quota_exceeded', 'Package storage quota exceeded');
      }
    }
    const final = this.blobPath(sha256);
    await mkdir(path.dirname(final), { recursive: true });
    const exists = await stat(final).then(() => true).catch(() => false);
    if (exists) await rm(tmp, { force: true });
    else await rename(tmp, final);
    return { storagePath: path.relative(this.ctx.paths.packages, final), size, sha256, sha512 };
  }

  openBlob(file: PackageFile): Readable {
    const full = path.resolve(this.ctx.paths.packages, file.storagePath);
    if (!full.startsWith(path.resolve(this.ctx.paths.packages) + path.sep)) throw AppError.notFound('File not found');
    return createReadStream(full);
  }

  /** Delete blobs that are no longer referenced by any package file */
  private async gcBlobs(paths: string[]): Promise<void> {
    for (const p of paths) {
      const refs = await this.ctx.prisma.packageFile.count({ where: { storagePath: p } });
      if (refs === 0) await rm(path.resolve(this.ctx.paths.packages, p), { force: true });
    }
  }

  /* ------------------------------- metadata ------------------------------ */

  async findPackage(ownerId: string, type: PackageType, name: string) {
    return this.ctx.prisma.package.findUnique({ where: { ownerId_type_nameLower: { ownerId, type, nameLower: name.toLowerCase() } } });
  }

  /** Create package + version + file in one step (used by every adapter) */
  async publish(input: {
    owner: User;
    actor: User;
    type: PackageType;
    name: string;
    version: string;
    filename: string;
    blob: StoredBlob;
    contentType?: string;
    metadata?: Record<string, unknown>;
    description?: string;
    isPrerelease?: boolean;
    repoName?: string | undefined;
    /** npm sends the whole version; other adapters may add files to a version */
    appendToVersion?: boolean;
  }): Promise<{ pkg: Package; version: PackageVersion; file: PackageFile }> {
    if (!/^[A-Za-z0-9@][A-Za-z0-9._\-/@+]{0,213}$/.test(input.name)) throw AppError.unprocessable('Invalid package name');
    if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(input.version)) throw AppError.unprocessable('Invalid version');
    if (!/^[A-Za-z0-9._+-][A-Za-z0-9._+@-]{0,254}$/.test(input.filename)) throw AppError.unprocessable('Invalid file name');
    let repoId: string | null = null;
    if (input.repoName) {
      const repo = await this.ctx.services.repos.find(input.owner.username, input.repoName);
      if (repo) repoId = repo.id;
    }
    let pkg = await this.findPackage(input.owner.id, input.type, input.name);
    if (!pkg) {
      pkg = await this.ctx.prisma.package.create({
        data: {
          ownerId: input.owner.id,
          repoId,
          type: input.type,
          name: input.name,
          nameLower: input.name.toLowerCase(),
          description: input.description ?? '',
          isPrivate: input.owner.visibility !== 'public',
        },
      });
    } else if (input.description || repoId) {
      pkg = await this.ctx.prisma.package.update({ where: { id: pkg.id }, data: { ...(input.description ? { description: input.description } : {}), ...(repoId && !pkg.repoId ? { repoId } : {}) } });
    }
    let version = await this.ctx.prisma.packageVersion.findUnique({ where: { packageId_version: { packageId: pkg.id, version: input.version } } });
    if (version && !input.appendToVersion && !this.ctx.config.packages.allow_overwrite) {
      throw AppError.conflict(`${input.name}@${input.version} already exists`);
    }
    if (!version) {
      version = await this.ctx.prisma.packageVersion.create({
        data: { packageId: pkg.id, version: input.version, metadataJson: JSON.stringify(input.metadata ?? {}), isPrerelease: input.isPrerelease ?? /-/.test(input.version), creatorId: input.actor.id },
      });
      await this.ctx.prisma.package.update({ where: { id: pkg.id }, data: { numVersions: { increment: 1 } } });
    } else if (input.metadata) {
      version = await this.ctx.prisma.packageVersion.update({ where: { id: version.id }, data: { metadataJson: JSON.stringify(input.metadata) } });
    }
    const existing = await this.ctx.prisma.packageFile.findUnique({ where: { versionId_name: { versionId: version.id, name: input.filename } } });
    if (existing && !this.ctx.config.packages.allow_overwrite) throw AppError.conflict(`File ${input.filename} already exists in ${input.name}@${input.version}`);
    const data = { storagePath: input.blob.storagePath, size: BigInt(input.blob.size), sha256: input.blob.sha256, sha512: input.blob.sha512, contentType: input.contentType ?? 'application/octet-stream' };
    const file = existing
      ? await this.ctx.prisma.packageFile.update({ where: { id: existing.id }, data })
      : await this.ctx.prisma.packageFile.create({ data: { versionId: version.id, name: input.filename, ...data } });
    if (existing && existing.storagePath !== file.storagePath) await this.gcBlobs([existing.storagePath]);
    await this.applyRetention(pkg);
    await this.ctx.services.audit.log({
      action: AUDIT_ACTIONS.packagePublish,
      actorId: input.actor.id,
      actorName: input.actor.username,
      targetType: 'package',
      targetId: pkg.id,
      targetName: `${input.type}:${input.owner.username}/${input.name}@${input.version}`,
      detail: { file: input.filename, size: input.blob.size },
    });
    this.logger.info({ type: input.type, owner: input.owner.username, name: input.name, version: input.version, file: input.filename, size: input.blob.size }, `${input.type} package ${input.name}@${input.version} published`);
    this.ctx.events.publish({
      type: 'package',
      action: 'published',
      repo: pkg.repoId ? await this.eventRepo(pkg.repoId) : null,
      actor: { id: input.actor.id, username: input.actor.username },
      packageId: pkg.id,
      packageType: input.type,
      packageName: input.name,
      version: input.version,
    });
    return { pkg, version, file };
  }

  private async eventRepo(repoId: string) {
    const repo = await this.ctx.services.repos.byId(repoId).catch(() => null);
    if (!repo) return null;
    return toEventRepo(repo);
  }

  /** keep_versions: delete the oldest versions beyond the limit */
  private async applyRetention(pkg: Package): Promise<void> {
    const keep = this.ctx.config.packages.keep_versions;
    if (keep <= 0) return;
    const versions = await this.ctx.prisma.packageVersion.findMany({ where: { packageId: pkg.id }, orderBy: { createdAt: 'desc' }, skip: keep });
    for (const v of versions) await this.deleteVersion(pkg, v, null);
  }

  async deleteVersion(pkg: Package, version: PackageVersion, actor: User | null): Promise<void> {
    const files = await this.ctx.prisma.packageFile.findMany({ where: { versionId: version.id } });
    await this.ctx.prisma.packageVersion.delete({ where: { id: version.id } });
    const remaining = await this.ctx.prisma.packageVersion.count({ where: { packageId: pkg.id } });
    if (remaining === 0) await this.ctx.prisma.package.delete({ where: { id: pkg.id } });
    else await this.ctx.prisma.package.update({ where: { id: pkg.id }, data: { numVersions: remaining } });
    await this.gcBlobs(files.map((f) => f.storagePath));
    if (actor) {
      await this.ctx.services.audit.log({ action: AUDIT_ACTIONS.packageDelete, actorId: actor.id, actorName: actor.username, targetType: 'package', targetId: pkg.id, targetName: `${pkg.type}:${pkg.name}@${version.version}` });
    }
    this.logger.info({ type: pkg.type, name: pkg.name, version: version.version, by: actor?.username ?? 'retention' }, `${pkg.type} package ${pkg.name}@${version.version} deleted`);
  }

  async countDownload(pkg: Package, version: PackageVersion, file: PackageFile): Promise<void> {
    await this.ctx.prisma.$transaction([
      this.ctx.prisma.packageFile.update({ where: { id: file.id }, data: { numDownloads: { increment: 1 } } }),
      this.ctx.prisma.packageVersion.update({ where: { id: version.id }, data: { numDownloads: { increment: 1 } } }),
      this.ctx.prisma.package.update({ where: { id: pkg.id }, data: { numDownloads: { increment: 1 } } }),
    ]);
  }
}
