// Loads playwright-core from the workspace so scripts outside apps/web can drive a browser.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, '../../apps/web/package.json'));
export const { chromium } = require('playwright-core');
export { existsSync } from 'node:fs';
