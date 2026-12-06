// Dev helper: visit pages as a signed-in user and print status, test ids and text.
//   BASE=... WORK=... node e2e/probe.mjs [path...]
import { openBrowser } from '../lib.mjs';
const s = await openBrowser({ login: process.env.ANON !== '1' });
for (const path of process.argv.slice(2)) {
  const status = await s.goto(path);
  const ids = await s.page.evaluate(() => [...new Set([...document.querySelectorAll('[data-testid]')].map((e) => e.getAttribute('data-testid')))]);
  const text = (await s.page.locator('main, body').first().innerText()).replace(/\s+/g, ' ').slice(0, 240);
  console.log(`${status} ${path} -> ${new URL(s.page.url()).pathname}\n   ids: ${ids.join(', ')}\n   text: ${text}\n   problems: ${JSON.stringify(s.takeProblems())}`);
}
await s.close();
