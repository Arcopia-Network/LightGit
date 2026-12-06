/**
 * Releases built on git tags, with binary assets stored on disk under
 * <attachments>/releases/<repoId>/<releaseId>/<assetId>.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform, type Readable } from 'node:stream';
import type { FastifyRequest } from 'fastify';
import type { Release, ReleaseAsset, User } from '@lightgit/db';
import { AppError, AUDIT_ACTIONS, isValidBranchName } from '@lightgit/shared';
import { GitError } from '@lightgit/git-core';
import type { AppContext } from '../context.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';
import { toEventRepo, type RepoWithOwner } from './repos.js';

export interface ReleaseInput {
  tagName: string;
  target?: string | undefined;
  title?: string | undefined;
  body?: string | undefined;
  isDraft?: boolean | undefined;
  isPrerelease?: boolean | undefined;
}

export class ReleaseService {
  private readonly logger: AppLogger;

  constructor(private readonly ctx: AppContext) {
    this.logger = moduleLogger(ctx.logger, 'releases');
  }

  private assetDir(repoId: string, releaseId: string): string {
    return path.join(this.ctx.paths.attachments, 'releases', repoId, releaseId);
  }

  assetPath(asset: Pick<ReleaseAsset, 'storagePath'>): string {
    const full = path.resolve(this.ctx.paths.attachments, asset.storagePath);
    if (!full.startsWith(path.resolve(this.ctx.paths.attachments) + path.sep)) throw AppError.notFound('Asset not found');
    return full;
  }

  private publisher(req: FastifyRequest): User {
    if (!req.user) throw AppError.unauthorized();
    return req.user;
  }

  async create(repo: RepoWithOwner, input: ReleaseInput, req: FastifyRequest): Promise<Release> {
    const user = this.publisher(req);
    if (!isValidBranchName(input.tagName)) throw AppError.unprocessable('Invalid tag name');
    const existing = await this.ctx.prisma.release.findUnique({ where: { repoId_tagName: { repoId: repo.id, tagName: input.tagName } } });
    if (existing && !existing.isTagOnly) throw AppError.conflict(`A release for tag "${input.tagName}" already exists`);

    const git = this.ctx.services.git.open(repo);
    let sha = '';
    const tagExists = await git.refExists(`refs/tags/${input.tagName}`);
    if (tagExists) {
      sha = (await git.resolve(`refs/tags/${input.tagName}`)) ?? '';
    } else if (!input.isDraft) {
      // Publishing creates the tag at the target
      const target = input.target || repo.defaultBranch;
      const targetSha = await git.resolve(target);
      if (!targetSha) throw AppError.unprocessable(`Target "${target}" does not exist`);
      try {
        await git.createTag(input.tagName, targetSha, {
          message: input.title || input.tagName,
          tagger: { name: user.fullName || user.username, email: user.email ?? `${user.username}@users.noreply.lightgit` },
        });
      } catch (err) {
        throw err instanceof GitError ? AppError.git(err.message) : err;
      }
      sha = targetSha;
      this.ctx.events.publish({ type: 'create', repo: toEventRepo(repo), actor: { id: user.id, username: user.username }, refName: input.tagName, refType: 'tag' });
    }

    const data = {
      authorId: user.id,
      targetCommitish: input.target || repo.defaultBranch,
      sha,
      title: input.title ?? '',
      bodyMarkdown: input.body ?? '',
      isDraft: input.isDraft ?? false,
      isPrerelease: input.isPrerelease ?? false,
      isTagOnly: false,
      publishedAt: input.isDraft ? null : new Date(),
    };
    const release = existing
      ? await this.ctx.prisma.release.update({ where: { id: existing.id }, data })
      : await this.ctx.prisma.release.create({ data: { repoId: repo.id, tagName: input.tagName, ...data } });

    await this.ctx.prisma.repository.update({ where: { id: repo.id }, data: { numReleases: await this.countPublished(repo.id) } });
    await this.ctx.services.audit.fromRequest(req, {
      action: AUDIT_ACTIONS.releaseCreate,
      targetType: 'release',
      targetId: release.id,
      targetName: `${repo.owner.username}/${repo.name}@${release.tagName}`,
      detail: { draft: release.isDraft, prerelease: release.isPrerelease },
    });
    this.logger.info({ repo: `${repo.owner.username}/${repo.name}`, tag: release.tagName, draft: release.isDraft }, 'release created');
    if (!release.isDraft) await this.afterPublish(repo, release, user, 'published');
    return release;
  }

  private async countPublished(repoId: string): Promise<number> {
    return this.ctx.prisma.release.count({ where: { repoId, isDraft: false, isTagOnly: false } });
  }

  private async afterPublish(repo: RepoWithOwner, release: Release, user: User, action: 'published' | 'updated'): Promise<void> {
    if (action === 'published') {
      await this.ctx.prisma.activity.create({
        data: { actorId: user.id, repoId: repo.id, kind: 'create_release', refName: release.tagName, isPrivate: repo.isPrivate, payloadJson: JSON.stringify({ title: release.title }) },
      });
    }
    this.ctx.events.publish({ type: 'release', action, repo: toEventRepo(repo), actor: { id: user.id, username: user.username }, releaseId: release.id, tagName: release.tagName });
  }

  async update(repo: RepoWithOwner, release: Release, input: Partial<ReleaseInput>, req: FastifyRequest): Promise<Release> {
    const user = this.publisher(req);
    const publishing = release.isDraft && input.isDraft === false;
    if (input.tagName && input.tagName !== release.tagName) {
      if (!release.isDraft) throw AppError.unprocessable('The tag of a published release cannot be changed');
      if (!isValidBranchName(input.tagName)) throw AppError.unprocessable('Invalid tag name');
      const clash = await this.ctx.prisma.release.findUnique({ where: { repoId_tagName: { repoId: repo.id, tagName: input.tagName } } });
      if (clash) throw AppError.conflict(`A release for tag "${input.tagName}" already exists`);
    }
    const tagName = input.tagName ?? release.tagName;
    let sha = release.sha;
    if (publishing) {
      const git = this.ctx.services.git.open(repo);
      if (!(await git.refExists(`refs/tags/${tagName}`))) {
        const target = input.target || release.targetCommitish || repo.defaultBranch;
        const targetSha = await git.resolve(target);
        if (!targetSha) throw AppError.unprocessable(`Target "${target}" does not exist`);
        await git.createTag(tagName, targetSha, {
          message: input.title ?? (release.title || tagName),
          tagger: { name: user.fullName || user.username, email: user.email ?? `${user.username}@users.noreply.lightgit` },
        });
        sha = targetSha;
      } else {
        sha = (await git.resolve(`refs/tags/${tagName}`)) ?? '';
      }
    }
    const updated = await this.ctx.prisma.release.update({
      where: { id: release.id },
      data: {
        tagName,
        ...(input.target !== undefined ? { targetCommitish: input.target } : {}),
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.body !== undefined ? { bodyMarkdown: input.body } : {}),
        ...(input.isPrerelease !== undefined ? { isPrerelease: input.isPrerelease } : {}),
        ...(input.isDraft !== undefined ? { isDraft: input.isDraft } : {}),
        ...(publishing ? { publishedAt: new Date(), sha } : {}),
      },
    });
    await this.ctx.prisma.repository.update({ where: { id: repo.id }, data: { numReleases: await this.countPublished(repo.id) } });
    this.logger.info({ repo: `${repo.owner.username}/${repo.name}`, tag: updated.tagName, published: publishing }, 'release updated');
    if (!updated.isDraft) await this.afterPublish(repo, updated, user, publishing ? 'published' : 'updated');
    return updated;
  }

  async remove(repo: RepoWithOwner, release: Release, deleteTag: boolean, req: FastifyRequest): Promise<void> {
    await this.ctx.prisma.release.delete({ where: { id: release.id } });
    await rm(this.assetDir(repo.id, release.id), { recursive: true, force: true });
    if (deleteTag) {
      const git = this.ctx.services.git.open(repo);
      if (await git.refExists(`refs/tags/${release.tagName}`)) {
        await git.deleteRef(`refs/tags/${release.tagName}`, undefined, this.ctx.services.git.hookEnv(this.ctx.services.repos.pushContext(repo, req)));
      }
    }
    await this.ctx.prisma.repository.update({ where: { id: repo.id }, data: { numReleases: await this.countPublished(repo.id) } });
    this.logger.info({ repo: `${repo.owner.username}/${repo.name}`, tag: release.tagName, deleteTag }, 'release deleted');
    if (req.user) {
      this.ctx.events.publish({ type: 'release', action: 'deleted', repo: toEventRepo(repo), actor: { id: req.user.id, username: req.user.username }, releaseId: release.id, tagName: release.tagName });
    }
  }

  /* -------------------------------- assets -------------------------------- */

  async addAsset(repo: RepoWithOwner, release: Release, filename: string, contentType: string, stream: Readable, uploaderId: string): Promise<ReleaseAsset> {
    const name = path.basename(filename).replace(/[\0/\\]/g, '_').slice(0, 255);
    if (!name || name === '.' || name === '..') throw AppError.unprocessable('Invalid asset file name');
    const clash = await this.ctx.prisma.releaseAsset.findUnique({ where: { releaseId_name: { releaseId: release.id, name } } });
    if (clash) throw AppError.conflict(`An asset named "${name}" already exists`);

    const id = randomUUID();
    const dir = this.assetDir(repo.id, release.id);
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, id);
    const max = this.ctx.config.storage.max_attachment_size;
    const hash = createHash('sha256');
    let size = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _e, cb) {
        size += chunk.length;
        if (size > max) {
          cb(new AppError('payload_too_large', `Asset exceeds the maximum size of ${max} bytes`));
          return;
        }
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    try {
      await pipeline(stream, meter, createWriteStream(file, { flags: 'wx' }));
      if ((stream as Readable & { truncated?: boolean }).truncated) {
        throw new AppError('payload_too_large', `Asset exceeds the maximum size of ${max} bytes`);
      }
    } catch (err) {
      await rm(file, { force: true });
      throw err;
    }
    const asset = await this.ctx.prisma.releaseAsset.create({
      data: {
        releaseId: release.id,
        name,
        storagePath: path.relative(this.ctx.paths.attachments, file),
        size: BigInt(size),
        contentType: contentType || 'application/octet-stream',
        sha256: hash.digest('hex'),
        uploaderId,
      },
    });
    this.logger.info({ repo: `${repo.owner.username}/${repo.name}`, tag: release.tagName, asset: name, size }, 'release asset uploaded');
    return asset;
  }

  async removeAsset(asset: ReleaseAsset): Promise<void> {
    await this.ctx.prisma.releaseAsset.delete({ where: { id: asset.id } });
    await rm(this.assetPath(asset), { force: true });
    this.logger.info({ asset: asset.name, releaseId: asset.releaseId }, 'release asset deleted');
  }

  async openAsset(asset: ReleaseAsset): Promise<Readable> {
    await this.ctx.prisma.$transaction([
      this.ctx.prisma.releaseAsset.update({ where: { id: asset.id }, data: { downloads: { increment: 1 } } }),
      this.ctx.prisma.release.update({ where: { id: asset.releaseId }, data: { numDownloads: { increment: 1 } } }),
    ]);
    return createReadStream(this.assetPath(asset));
  }
}
