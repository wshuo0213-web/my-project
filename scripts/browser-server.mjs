/**
 * Optional dev helper: launch a headless Chrome that other scripts can connect
 * to over Playwright's WebSocket endpoint.
 *
 * This is useful when a sandbox forbids Chrome's internal IPC, or when several
 * QA / demo scripts should reuse one browser process.
 *
 *   node scripts/browser-server.mjs
 *   BROWSER_WS_ENDPOINT=ws://127.0.0.1:xxxxx node scripts/smoke.mjs
 */
import { chromium } from 'playwright-core';

const executablePath =
  process.env.CHROME_PATH ||
  'C:/Program Files/Google/Chrome/Application/chrome.exe';

const browserServer = await chromium.launchServer({
  executablePath,
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

console.log(`BROWSER_WS_ENDPOINT=${browserServer.wsEndpoint()}`);
console.log('Headless Chrome is ready. Press Ctrl+C to close it.');

const shutdown = async () => {
  try {
    await browserServer.close();
  } finally {
    process.exit(0);
  }
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Keep the Node process (and therefore the browser server) alive.
await new Promise(() => {});
