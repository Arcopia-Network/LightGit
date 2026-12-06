/** Runtime settings: persisted in system_settings, overriding the matching config.toml keys */
import type { AppConfig } from '@lightgit/config';
import type { DbClient } from '@lightgit/db';
import type { MailerSettings, RuntimeSettings } from '../context.js';
import type { SecretBox } from '../lib/crypto.js';

const KEY = 'runtime';

export interface MailerSettingsPatch {
  enabled?: boolean;
  host?: string;
  port?: number;
  secure?: boolean;
  username?: string;
  password?: string;
  clearPassword?: boolean;
  fromName?: string;
  fromAddress?: string;
  timeoutMs?: number;
}

export type RuntimeSettingsPatch = Partial<Omit<RuntimeSettings, 'mailer'>> & {
  mailer?: MailerSettingsPatch;
};

export interface PublicMailerSettings {
  enabled: boolean;
  host: string;
  port: number;
  secure: boolean;
  username: string;
  hasPassword: boolean;
  fromName: string;
  fromAddress: string;
  timeoutMs: number;
}

export interface PublicRuntimeSettings extends Omit<RuntimeSettings, 'mailer'> {
  mailer: PublicMailerSettings;
}

export function defaultMailerSettings(config: AppConfig): MailerSettings {
  return {
    enabled: config.mailer.enabled,
    host: config.mailer.host,
    port: config.mailer.port,
    secure: config.mailer.secure,
    username: config.mailer.username,
    password: config.mailer.password,
    fromName: config.mailer.from_name,
    fromAddress: config.mailer.from_address,
    timeoutMs: config.mailer.timeout,
  };
}

export function defaultSettings(config: AppConfig): RuntimeSettings {
  return {
    appName: config.server.app_name,
    allowRegistration: config.security.allow_registration,
    requireEmailVerification: config.security.require_email_verification,
    disableOrgCreation: config.admin.disable_org_creation,
    maintenanceMode: config.admin.maintenance_mode,
    siteNotice: config.admin.site_notice,
    mailer: defaultMailerSettings(config),
  };
}

function decryptMailerPassword(raw: string | undefined, fallback: string, secrets?: SecretBox): string {
  if (raw === undefined) return fallback;
  if (!raw) return '';
  if (secrets && raw.startsWith('v1.')) {
    try {
      return secrets.decrypt(raw);
    } catch {
      return fallback;
    }
  }
  return raw;
}

export async function loadSettings(prisma: DbClient, config: AppConfig, secrets?: SecretBox): Promise<RuntimeSettings> {
  const row = await prisma.systemSetting.findUnique({ where: { key: KEY } });
  const base = defaultSettings(config);
  if (!row) return base;
  try {
    const parsed = JSON.parse(row.valueJson) as Partial<RuntimeSettings>;
    const mailerPatch = parsed.mailer;
    const mailer: MailerSettings = mailerPatch
      ? {
          ...base.mailer,
          ...mailerPatch,
          password: decryptMailerPassword(mailerPatch.password, base.mailer.password, secrets),
        }
      : base.mailer;
    return { ...base, ...parsed, mailer };
  } catch {
    return base;
  }
}

export async function saveSettings(
  prisma: DbClient,
  target: RuntimeSettings,
  patch: RuntimeSettingsPatch,
  secrets?: SecretBox,
): Promise<RuntimeSettings> {
  const { mailer: mailerPatch, ...topPatch } = patch;
  for (const [k, v] of Object.entries(topPatch)) {
    if (v !== undefined) (target as unknown as Record<string, unknown>)[k] = v;
  }
  if (mailerPatch) {
    const { password, clearPassword, ...rest } = mailerPatch;
    for (const [k, v] of Object.entries(rest)) {
      if (v !== undefined) (target.mailer as unknown as Record<string, unknown>)[k] = v;
    }
    if (clearPassword) {
      target.mailer.password = '';
    } else if (password !== undefined) {
      target.mailer.password = password;
    }
  }

  const persisted: RuntimeSettings = {
    ...target,
    mailer: {
      ...target.mailer,
      password: secrets && target.mailer.password ? secrets.encrypt(target.mailer.password) : target.mailer.password,
    },
  };

  await prisma.systemSetting.upsert({
    where: { key: KEY },
    create: { key: KEY, valueJson: JSON.stringify(persisted) },
    update: { valueJson: JSON.stringify(persisted) },
  });
  return target;
}

export function sanitizeSettingsForApi(settings: RuntimeSettings): PublicRuntimeSettings {
  const { password, ...restMailer } = settings.mailer;
  return {
    ...settings,
    mailer: {
      ...restMailer,
      hasPassword: Boolean(password),
    },
  };
}
