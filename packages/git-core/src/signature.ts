/**
 * Commit/tag signature extraction. Cryptographic verification is done by the
 * API (openpgp for GPG, node:crypto for SSH signatures) against the keys
 * registered by users.
 */
import type { GitCommit } from './types.js';

export type SignatureKind = 'gpg' | 'ssh' | 'x509' | 'none';

export function signatureKind(armored: string | null): SignatureKind {
  if (!armored) return 'none';
  if (armored.includes('-----BEGIN PGP SIGNATURE-----')) return 'gpg';
  if (armored.includes('-----BEGIN SSH SIGNATURE-----')) return 'ssh';
  if (armored.includes('-----BEGIN SIGNED MESSAGE-----') || armored.includes('-----BEGIN CMS-----')) return 'x509';
  return 'none';
}

export interface SignedCommit {
  sha: string;
  kind: SignatureKind;
  signature: string;
  payload: string;
  committerEmail: string;
  committerName: string;
}

export function signedPartsOf(commit: GitCommit): SignedCommit | null {
  if (!commit.signature || !commit.signedPayload) return null;
  return {
    sha: commit.sha,
    kind: signatureKind(commit.signature),
    signature: commit.signature,
    payload: commit.signedPayload,
    committerEmail: commit.committer.email,
    committerName: commit.committer.name,
  };
}
