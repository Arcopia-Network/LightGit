import type { AuthSubject } from '@lightgit/shared';
import type { User } from '@lightgit/db';
import type { AppContext } from './context.js';

declare module 'fastify' {
  interface FastifyInstance {
    ctx: AppContext;
  }
  interface FastifyRequest {
    /** Auth subject (kind = anonymous when unauthenticated) */
    auth: AuthSubject;
    /** Currently signed-in user (token / cookie / basic / sshKey subjects) */
    user: User | null;
    /** Current session id (cookie login) */
    sessionId: string | null;
    /** Set by the error handler so the access log can include the failure reason */
    errorSummary?: { code: string; message: string };
  }
  interface FastifyContextConfig {
    /** Skip CSRF checks (e.g. Git protocol, Runner API) */
    skipCsrf?: boolean;
    /** Route authenticates itself (git protocol, LFS, internal hooks): skip the session/PAT plugin */
    selfAuth?: boolean;
  }
}

export {};
