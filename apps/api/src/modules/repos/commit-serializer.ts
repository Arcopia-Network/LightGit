/**
 * Commit DTO shared by the code and pull request routes: author / committer
 * linked to LightGit users through verified emails, plus the cached signature
 * verification state.
 */
import type { GitCommit, Repo } from '@lightgit/git-core';
import type { AppContext } from '../../context.js';
import { avatarFor } from '../../serializers.js';
import type { RepoWithOwner } from '../../services/repos.js';
import type { SignatureResult } from '../../services/signatures.js';

export type UserByEmail = Map<string, { id: string; username: string; avatarUrl: string }>;

export async function usersByEmail(ctx: AppContext, emails: string[]): Promise<UserByEmail> {
  const lower = Array.from(new Set(emails.map((e) => e.toLowerCase()).filter(Boolean)));
  if (lower.length === 0) return new Map();
  const rows = await ctx.prisma.userEmail.findMany({ where: { emailLower: { in: lower }, isVerified: true }, include: { user: true } });
  return new Map(rows.map((r) => [r.emailLower, { id: r.user.id, username: r.user.username, avatarUrl: avatarFor(r.user) }]));
}

export function serializeCommit(c: GitCommit, users: UserByEmail, sig: SignatureResult | null) {
  const person = (s: GitCommit['author']) => ({ name: s.name, email: s.email, date: s.date, user: users.get(s.email.toLowerCase()) ?? null });
  return {
    sha: c.sha,
    shortSha: c.sha.slice(0, 10),
    title: c.title,
    body: c.body,
    message: c.message,
    author: person(c.author),
    committer: person(c.committer),
    parents: c.parents,
    signature: sig && sig.state !== 'unsigned' ? { state: sig.state, type: sig.sigType, signerKeyId: sig.signerKeyId, signerEmail: sig.signerEmail, reason: sig.reason } : null,
  };
}

export async function serializeCommits(ctx: AppContext, repo: RepoWithOwner, git: Repo, commits: GitCommit[]) {
  const users = await usersByEmail(ctx, commits.flatMap((c) => [c.author.email, c.committer.email]));
  const sigs = await ctx.services.signatures.forCommits(repo.id, git, commits.map((c) => c.sha));
  return commits.map((c) => serializeCommit(c, users, sigs.get(c.sha) ?? null));
}
