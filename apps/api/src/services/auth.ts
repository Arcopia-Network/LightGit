/**
 * Auth service: registration / login / 2FA / sessions / PAT resolution
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { User } from '@lightgit/db';
import {
  AppError,
  AUDIT_ACTIONS,
  type AuthSubject,
  type TokenScope,
  TOKEN_SCOPES,
  isValidEmail,
  parseCsv,
  validateName,
} from '@lightgit/shared';
import type { AppContext } from '../context.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';
import {
  generateAccessToken,
  hashPassword,
  needsRehash,
  randomBase62,
  sha256Hex,
  verifyPassword,
} from '../lib/crypto.js';
import {
  generateRecoveryCodes,
  generateTotpSecret,
  normalizeRecoveryCode,
  totpUri,
  verifyTotp,
} from '../lib/totp.js';

export const REFRESH_COOKIE_SUFFIX = '_refresh';

export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  sessionId: string;
  refreshExpiresAt: Date;
}

export type LoginResult =
  | { kind: 'success'; user: User; tokens: SessionTokens }
  | { kind: 'two_factor_required'; challengeToken: string };

export class AuthService {
  /** Last used TOTP time step (replay protection): userId → step */
  private readonly usedTotpSteps = new Map<string, number>();

  private readonly logger: AppLogger;

  constructor(private readonly ctx: AppContext) {
    this.logger = moduleLogger(ctx.logger, 'auth');
  }

  private get sec() {
    return this.ctx.config.security;
  }

  passwordParams() {
    return {
      memoryCost: this.sec.argon2_memory_cost,
      timeCost: this.sec.argon2_time_cost,
      parallelism: this.sec.argon2_parallelism,
    };
  }

  validatePasswordStrength(password: string): void {
    if (password.length < this.sec.password_min_length) {
      throw AppError.unprocessable(`Password must be at least ${this.sec.password_min_length} characters`);
    }
    if (this.sec.password_require_mixed) {
      const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(password)).length;
      if (classes < 3) throw AppError.unprocessable('Password must contain at least three of: uppercase, lowercase, digits, symbols');
    }
  }

  async ensureNameAvailable(username: string): Promise<void> {
    const err = validateName(username, 'user');
    if (err) throw AppError.unprocessable(err);
    if (this.sec.reserved_usernames.map((n) => n.toLowerCase()).includes(username.toLowerCase())) {
      throw AppError.unprocessable('This name is reserved');
    }
    const exists = await this.ctx.prisma.user.findUnique({
      where: { usernameLower: username.toLowerCase() },
      select: { id: true },
    });
    if (exists) throw AppError.conflict('Username or organization name is already taken');
  }

  private checkEmailDomain(email: string): void {
    const domain = email.split('@')[1]?.toLowerCase() ?? '';
    const allowed = this.sec.allowed_email_domains.map((d) => d.toLowerCase());
    const blocked = this.sec.blocked_email_domains.map((d) => d.toLowerCase());
    if (allowed.length > 0 && !allowed.includes(domain)) {
      throw AppError.forbidden('Registration is not allowed for this email domain');
    }
    if (blocked.includes(domain)) throw AppError.forbidden('Registration is not allowed for this email domain');
  }

  /** Create a user (registration / admin creation / initial setup) */
  async createUser(input: {
    username: string;
    email: string;
    password: string;
    fullName?: string;
    isAdmin?: boolean;
    emailVerified?: boolean;
    skipDomainCheck?: boolean;
  }): Promise<User> {
    await this.ensureNameAvailable(input.username);
    if (!isValidEmail(input.email)) throw AppError.unprocessable('Invalid email address');
    if (!input.skipDomainCheck) this.checkEmailDomain(input.email);
    this.validatePasswordStrength(input.password);

    const emailLower = input.email.toLowerCase();
    const emailTaken = await this.ctx.prisma.user.findUnique({ where: { emailLower }, select: { id: true } });
    if (emailTaken) throw AppError.conflict('Email is already registered');

    const passwordHash = await hashPassword(input.password, this.passwordParams());
    const verified = input.emailVerified ?? !this.ctx.settings.requireEmailVerification;

    return this.ctx.prisma.user.create({
      data: {
        type: 'user',
        username: input.username,
        usernameLower: input.username.toLowerCase(),
        email: input.email,
        emailLower,
        fullName: input.fullName ?? '',
        passwordHash,
        isAdmin: input.isAdmin ?? false,
        emailVerified: verified,
        emails: {
          create: { email: input.email, emailLower, isPrimary: true, isVerified: verified },
        },
      },
    });
  }

  async register(
    input: { username: string; email: string; password: string; fullName?: string | undefined },
    req: FastifyRequest,
  ): Promise<User> {
    if (this.ctx.services.setup.isRequired) {
      throw new AppError('service_unavailable', 'Setup has not been completed');
    }
    if (!this.ctx.settings.allowRegistration) {
      throw AppError.forbidden('Registration is disabled');
    }
    const user = await this.createUser({
      username: input.username,
      email: input.email,
      password: input.password,
      ...(input.fullName ? { fullName: input.fullName } : {}),
    });
    await this.ctx.services.audit.log({
      action: AUDIT_ACTIONS.userRegister,
      actorId: user.id,
      actorName: user.username,
      targetType: 'user',
      targetId: user.id,
      targetName: user.username,
      ip: req.ip,
      userAgent: req.headers['user-agent'] ?? '',
    });
    return user;
  }

  /* ------------------------------ Login ------------------------------ */

  async findByLogin(login: string): Promise<User | null> {
    const lower = login.trim().toLowerCase();
    const where = lower.includes('@') ? { emailLower: lower } : { usernameLower: lower };
    const user = await this.ctx.prisma.user.findUnique({ where });
    if (!user || user.type !== 'user' || user.deletedAt) return null;
    return user;
  }

  /**
   * Verify username and password and handle lockout. Returns the user on success; throws a uniform error on failure (does not reveal whether the account exists).
   */
  async verifyCredentials(login: string, password: string, ip: string, ua = ''): Promise<User> {
    const user = await this.findByLogin(login);
    const rl = this.sec.rate_limit;

    if (user?.lockedUntil && user.lockedUntil > new Date()) {
      await this.ctx.services.audit.log({
        action: AUDIT_ACTIONS.userLoginFailed,
        actorId: user.id,
        actorName: user.username,
        targetType: 'user',
        targetId: user.id,
        result: 'failure',
        ip,
        userAgent: ua,
        detail: { reason: 'locked' },
      });
      throw new AppError('rate_limited', 'Too many failed login attempts. Account temporarily locked, please try again later');
    }

    const ok = await verifyPassword(password, user?.passwordHash);
    if (!user || !ok) {
      if (user) {
        const failed = user.failedLogins + 1;
        const lock = rl.enabled && failed >= rl.lockout_threshold;
        if (lock) {
          this.logger.warn(
            { user: user.username, ip, failedAttempts: failed, lockMs: rl.lockout_duration },
            `account ${user.username} locked after ${failed} failed login attempts`,
          );
        }
        await this.ctx.prisma.user.update({
          where: { id: user.id },
          data: {
            failedLogins: lock ? 0 : failed,
            lockedUntil: lock ? new Date(Date.now() + rl.lockout_duration) : user.lockedUntil,
          },
        });
      }
      await this.ctx.services.audit.log({
        action: AUDIT_ACTIONS.userLoginFailed,
        actorId: user?.id ?? null,
        actorName: user?.username ?? login.slice(0, 100),
        targetType: 'user',
        targetId: user?.id ?? '',
        result: 'failure',
        ip,
        userAgent: ua,
        detail: { reason: 'bad_credentials' },
      });
      throw AppError.unauthorized('Invalid username or password');
    }

    if (!user.isActive) throw AppError.forbidden('Account is disabled');

    // Transparently upgrade hash parameters
    const updates: { failedLogins?: number; lockedUntil?: null; passwordHash?: string } = {};
    if (user.failedLogins > 0 || user.lockedUntil) {
      updates.failedLogins = 0;
      updates.lockedUntil = null;
    }
    if (user.passwordHash && needsRehash(user.passwordHash, this.passwordParams())) {
      updates.passwordHash = await hashPassword(password, this.passwordParams());
    }
    if (Object.keys(updates).length > 0) {
      await this.ctx.prisma.user.update({ where: { id: user.id }, data: updates });
    }
    return user;
  }

  async login(
    input: { username: string; password: string; rememberMe?: boolean },
    req: FastifyRequest,
  ): Promise<LoginResult> {
    const ua = req.headers['user-agent'] ?? '';
    const user = await this.verifyCredentials(input.username, input.password, req.ip, ua);

    if (user.twoFactorEnabled && this.sec.two_factor.enabled) {
      const challengeToken = this.ctx.purposeJwt.sign(
        { sub: user.id, typ: '2fa_challenge', remember: Boolean(input.rememberMe) },
        5 * 60_000,
      );
      return { kind: 'two_factor_required', challengeToken };
    }

    const tokens = await this.createSession(user, req, { twoFactorOk: false });
    await this.afterLogin(user, req, 'password');
    return { kind: 'success', user, tokens };
  }

  async completeTwoFactorLogin(challengeToken: string, code: string, req: FastifyRequest): Promise<LoginResult> {
    const payload = this.ctx.purposeJwt.verify(challengeToken, '2fa_challenge');
    if (!payload) throw AppError.unauthorized('Two-factor session expired, please sign in again');
    const user = await this.ctx.prisma.user.findUnique({ where: { id: payload.sub } });
    if (!user || !user.isActive) throw AppError.unauthorized('Account unavailable');

    const ok = await this.verifySecondFactor(user, code);
    if (!ok) {
      await this.ctx.services.audit.log({
        action: AUDIT_ACTIONS.userLoginFailed,
        actorId: user.id,
        actorName: user.username,
        targetType: 'user',
        targetId: user.id,
        result: 'failure',
        ip: req.ip,
        userAgent: req.headers['user-agent'] ?? '',
        detail: { reason: 'bad_2fa_code' },
      });
      throw AppError.unauthorized('Invalid verification code');
    }
    const tokens = await this.createSession(user, req, { twoFactorOk: true });
    await this.afterLogin(user, req, '2fa');
    return { kind: 'success', user, tokens };
  }

  private async afterLogin(user: User, req: FastifyRequest, method: string): Promise<void> {
    await this.ctx.prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date(), lastActiveAt: new Date() },
    });
    await this.ctx.services.audit.log({
      action: AUDIT_ACTIONS.userLogin,
      actorId: user.id,
      actorName: user.username,
      targetType: 'user',
      targetId: user.id,
      targetName: user.username,
      ip: req.ip,
      userAgent: req.headers['user-agent'] ?? '',
      detail: { method },
    });
  }

  /* ------------------------------ Sessions ------------------------------ */

  async createSession(
    user: User,
    req: FastifyRequest,
    opts: { twoFactorOk: boolean },
  ): Promise<SessionTokens> {
    const refreshToken = randomBase62(48);
    const refreshExpiresAt = new Date(Date.now() + this.sec.refresh_token_ttl);
    const session = await this.ctx.prisma.session.create({
      data: {
        userId: user.id,
        refreshHash: sha256Hex(refreshToken),
        userAgent: (req.headers['user-agent'] ?? '').slice(0, 500),
        ip: req.ip,
        twoFactorOk: opts.twoFactorOk,
        expiresAt: refreshExpiresAt,
      },
    });
    this.logger.debug({ user: user.username, sessionId: session.id, ip: req.ip }, 'session created');
    const accessToken = this.signAccess(user.id, session.id);
    return { accessToken, refreshToken: `${session.id}.${refreshToken}`, sessionId: session.id, refreshExpiresAt };
  }

  signAccess(userId: string, sessionId: string): string {
    return this.ctx.sessionJwt.sign({ sub: userId, typ: 'access', sid: sessionId }, this.sec.access_token_ttl);
  }

  /** Exchange a refresh token for a new access token; returns null if invalid */
  async refresh(refreshCookie: string): Promise<{ userId: string; sessionId: string; accessToken: string } | null> {
    const dot = refreshCookie.indexOf('.');
    if (dot <= 0) return null;
    const sessionId = refreshCookie.slice(0, dot);
    const secret = refreshCookie.slice(dot + 1);
    const session = await this.ctx.prisma.session.findUnique({ where: { id: sessionId } });
    if (!session || session.revokedAt || session.expiresAt < new Date()) return null;
    if (session.refreshHash !== sha256Hex(secret)) return null;
    await this.ctx.prisma.session.update({ where: { id: session.id }, data: { lastUsedAt: new Date() } });
    return { userId: session.userId, sessionId: session.id, accessToken: this.signAccess(session.userId, session.id) };
  }

  async revokeSession(sessionId: string): Promise<void> {
    await this.ctx.prisma.session.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async revokeAllSessions(userId: string, exceptSessionId?: string | null): Promise<void> {
    await this.ctx.prisma.session.updateMany({
      where: { userId, revokedAt: null, ...(exceptSessionId ? { NOT: { id: exceptSessionId } } : {}) },
      data: { revokedAt: new Date() },
    });
  }

  setSessionCookies(reply: FastifyReply, tokens: SessionTokens): void {
    const base = {
      httpOnly: true,
      secure: this.sec.cookie_secure,
      sameSite: this.sec.cookie_same_site,
      path: '/',
      ...(this.sec.cookie_domain ? { domain: this.sec.cookie_domain } : {}),
    } as const;
    void reply.setCookie(this.sec.cookie_name, tokens.accessToken, {
      ...base,
      maxAge: Math.floor(this.sec.refresh_token_ttl / 1000),
    });
    void reply.setCookie(this.sec.cookie_name + REFRESH_COOKIE_SUFFIX, tokens.refreshToken, {
      ...base,
      maxAge: Math.floor(this.sec.refresh_token_ttl / 1000),
    });
  }

  clearSessionCookies(reply: FastifyReply): void {
    const opts = { path: '/', ...(this.sec.cookie_domain ? { domain: this.sec.cookie_domain } : {}) };
    void reply.clearCookie(this.sec.cookie_name, opts);
    void reply.clearCookie(this.sec.cookie_name + REFRESH_COOKIE_SUFFIX, opts);
  }

  /* ------------------------------ 2FA ------------------------------ */

  async beginTwoFactorSetup(user: User): Promise<{ secret: string; uri: string }> {
    if (!this.sec.two_factor.enabled) throw AppError.forbidden('Two-factor authentication is not enabled on this site');
    if (user.twoFactorEnabled) throw AppError.conflict('Two-factor authentication is already enabled');
    const secret = generateTotpSecret();
    await this.ctx.prisma.user.update({
      where: { id: user.id },
      data: { totpSecretEnc: this.ctx.secrets.encrypt(secret) },
    });
    const uri = totpUri({
      secret,
      account: user.username,
      issuer: this.sec.two_factor.issuer,
      periodSeconds: Math.round(this.sec.two_factor.period / 1000),
    });
    return { secret, uri };
  }

  async enableTwoFactor(user: User, code: string, req: FastifyRequest): Promise<string[]> {
    if (user.twoFactorEnabled) throw AppError.conflict('Two-factor authentication is already enabled');
    if (!user.totpSecretEnc) throw AppError.badRequest('Two-factor setup has not been started');
    const secret = this.ctx.secrets.decrypt(user.totpSecretEnc);
    if (this.checkTotp(user.id, secret, code) === null) throw AppError.unprocessable('Invalid verification code');

    const codes = await this.regenerateRecoveryCodes(user.id);
    await this.ctx.prisma.user.update({
      where: { id: user.id },
      data: { twoFactorEnabled: true, totpActivatedAt: new Date() },
    });
    await this.ctx.services.audit.fromRequest(req, {
      action: AUDIT_ACTIONS.userTwoFactorEnable,
      targetType: 'user',
      targetId: user.id,
      targetName: user.username,
    });
    return codes;
  }

  async disableTwoFactor(user: User, password: string, code: string | undefined, req: FastifyRequest): Promise<void> {
    if (!user.twoFactorEnabled) throw AppError.badRequest('Two-factor authentication is not enabled');
    if (this.sec.two_factor.enforce && !user.isAdmin) throw AppError.forbidden('Two-factor authentication is required by this site');
    if (!(await verifyPassword(password, user.passwordHash))) throw AppError.unauthorized('Incorrect password');
    if (!code || !(await this.verifySecondFactor(user, code))) throw AppError.unauthorized('Invalid verification code');
    await this.ctx.prisma.$transaction([
      this.ctx.prisma.user.update({
        where: { id: user.id },
        data: { twoFactorEnabled: false, totpSecretEnc: null, totpActivatedAt: null },
      }),
      this.ctx.prisma.recoveryCode.deleteMany({ where: { userId: user.id } }),
    ]);
    await this.ctx.services.audit.fromRequest(req, {
      action: AUDIT_ACTIONS.userTwoFactorDisable,
      targetType: 'user',
      targetId: user.id,
      targetName: user.username,
    });
  }

  async regenerateRecoveryCodes(userId: string): Promise<string[]> {
    const codes = generateRecoveryCodes(this.sec.two_factor.recovery_code_count);
    await this.ctx.prisma.$transaction([
      this.ctx.prisma.recoveryCode.deleteMany({ where: { userId } }),
      this.ctx.prisma.recoveryCode.createMany({
        data: codes.map((c) => ({ userId, codeHash: sha256Hex(normalizeRecoveryCode(c)) })),
      }),
    ]);
    return codes;
  }

  private checkTotp(userId: string, secret: string, code: string): number | null {
    const step = verifyTotp(secret, code, {
      periodSeconds: Math.round(this.sec.two_factor.period / 1000),
      skew: this.sec.two_factor.skew,
    });
    if (step === null) return null;
    const last = this.usedTotpSteps.get(userId);
    if (last !== undefined && step <= last) return null; // replay
    this.usedTotpSteps.set(userId, step);
    return step;
  }

  /** TOTP or recovery code */
  async verifySecondFactor(user: User, code: string): Promise<boolean> {
    if (!user.totpSecretEnc) return false;
    const trimmed = code.trim();
    if (/^\d{6,8}$/.test(trimmed)) {
      const secret = this.ctx.secrets.decrypt(user.totpSecretEnc);
      return this.checkTotp(user.id, secret, trimmed) !== null;
    }
    const hash = sha256Hex(normalizeRecoveryCode(trimmed));
    const rc = await this.ctx.prisma.recoveryCode.findFirst({
      where: { userId: user.id, codeHash: hash, usedAt: null },
    });
    if (!rc) return false;
    const res = await this.ctx.prisma.recoveryCode.updateMany({
      where: { id: rc.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    return res.count === 1;
  }

  /* ------------------------------ PAT ------------------------------ */

  async createAccessToken(
    user: User,
    input: { name: string; scopes: TokenScope[]; expiresInDays: number },
    req: FastifyRequest,
  ) {
    const count = await this.ctx.prisma.accessToken.count({ where: { userId: user.id, revokedAt: null } });
    if (count >= this.sec.tokens.max_per_user) throw AppError.unprocessable('Token limit reached');
    if (input.scopes.includes('admin:site') && !user.isAdmin) {
      throw AppError.forbidden('Only site administrators can request the admin:site scope');
    }
    let ttlMs = input.expiresInDays > 0 ? input.expiresInDays * 86_400_000 : this.sec.tokens.default_ttl;
    if (this.sec.tokens.max_ttl > 0 && (ttlMs === 0 || ttlMs > this.sec.tokens.max_ttl)) {
      ttlMs = this.sec.tokens.max_ttl;
    }
    const { token, hash, last8 } = generateAccessToken(this.sec.tokens.prefix);
    const record = await this.ctx.prisma.accessToken.create({
      data: {
        userId: user.id,
        name: input.name,
        tokenHash: hash,
        tokenLast8: last8,
        scopes: input.scopes.join(','),
        expiresAt: ttlMs > 0 ? new Date(Date.now() + ttlMs) : null,
      },
    });
    await this.ctx.services.audit.fromRequest(req, {
      action: AUDIT_ACTIONS.tokenCreate,
      targetType: 'token',
      targetId: record.id,
      targetName: record.name,
      detail: { scopes: input.scopes },
    });
    return { record, token };
  }

  /** Resolve a PAT → auth subject (returns null if invalid) */
  async resolveAccessToken(token: string, ip: string): Promise<{ subject: AuthSubject; user: User } | null> {
    const record = await this.ctx.prisma.accessToken.findUnique({
      where: { tokenHash: sha256Hex(token) },
      include: { user: true },
    });
    if (!record || record.revokedAt) return null;
    if (record.expiresAt && record.expiresAt < new Date()) return null;
    if (!record.user.isActive || record.user.deletedAt) return null;

    // Throttle lastUsedAt writes (once per minute)
    if (!record.lastUsedAt || Date.now() - record.lastUsedAt.getTime() > 60_000) {
      void this.ctx.prisma.accessToken
        .update({ where: { id: record.id }, data: { lastUsedAt: new Date(), lastUsedIp: ip } })
        .catch(() => undefined);
    }
    const valid = new Set<string>(TOKEN_SCOPES);
    const scopes = parseCsv(record.scopes).filter((s): s is TokenScope => valid.has(s));
    return {
      user: record.user,
      subject: {
        kind: 'token',
        userId: record.userId,
        isAdmin: record.user.isAdmin,
        tokenId: record.id,
        scopes,
      },
    };
  }

  /**
   * Basic auth for Git over HTTP: the password field may contain a PAT;
   * account passwords are only allowed when allow_password_over_http=true and 2FA is not enabled.
   */
  async resolveBasicAuth(
    username: string,
    password: string,
    ip: string,
  ): Promise<{ subject: AuthSubject; user: User } | null> {
    const viaToken = await this.resolveAccessToken(password, ip);
    if (viaToken) {
      // Username must match the token owner (placeholders like x-access-token / oauth2 are allowed)
      const placeholder = ['x-access-token', 'oauth2', 'token', 'git'].includes(username.toLowerCase());
      if (!placeholder && viaToken.user.usernameLower !== username.toLowerCase()) return null;
      return viaToken;
    }
    if (!this.sec.tokens.allow_password_over_http) return null;
    try {
      const user = await this.verifyCredentials(username, password, ip);
      if (user.twoFactorEnabled) return null;
      return { user, subject: { kind: 'user', userId: user.id, isAdmin: user.isAdmin, via: 'basic' } };
    } catch {
      return null;
    }
  }
}
