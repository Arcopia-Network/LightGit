/** Runtime settings: persisted in system_settings, overriding the matching config.toml keys */
import type { AppConfig } from '@lightgit/config';
import type { DbClient } from '@lightgit/db';
import type { RuntimeSettings } from '../context.js';

const KEY = 'runtime';

export function defaultSettings(config: AppConfig): RuntimeSettings {
  return {
    appName: config.server.app_name,
    allowRegistration: config.security.allow_registration,
    requireEmailVerification: config.security.require_email_verification,
    disableOrgCreation: config.admin.disable_org_creation,
    maintenanceMode: config.admin.maintenance_mode,
    siteNotice: config.admin.site_notice,
  };
}

export async function loadSettings(prisma: DbClient, config: AppConfig): Promise<RuntimeSettings> {
  const row = await prisma.systemSetting.findUnique({ where: { key: KEY } });
  const base = defaultSettings(config);
  if (!row) return base;
  try {
    return { ...base, ...(JSON.parse(row.valueJson) as Partial<RuntimeSettings>) };
  } catch {
    return base;
  }
}

export async function saveSettings(
  prisma: DbClient,
  target: RuntimeSettings,
  patch: Partial<RuntimeSettings>,
): Promise<RuntimeSettings> {
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) (target as unknown as Record<string, unknown>)[k] = v;
  }
  await prisma.systemSetting.upsert({
    where: { key: KEY },
    create: { key: KEY, valueJson: JSON.stringify(target) },
    update: { valueJson: JSON.stringify(target) },
  });
  return target;
}
