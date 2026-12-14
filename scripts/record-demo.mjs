/**
 * Record a real browser walkthrough of LiveTalk into docs/demo-frames/*.png.
 * The companion scripts/build-gif.py assembles those frames into docs/demo.gif.
 *
 * The script starts its own server on an ephemeral port with a fresh temp data
 * directory. If AI_API_KEY is configured (in .env or the environment), the real
 * streaming model is used; otherwise the built-in Mock provider is used.
 *
 * Usage:
 *   npm run demo
 *   BROWSER_WS_ENDPOINT=ws://... npm run demo     # attach to a shared browser
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

import { chromium } from 'playwright-core';

import { createApp } from '../server/app.js';
import { loadConfig, loadEnvFile } from '../server/config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const framesDir = path.join(rootDir, 'docs', 'demo-frames');

const executablePath =
  process.env.CHROME_PATH ||
  'C:/Program Files/Google/Chrome/Application/chrome.exe';

loadEnvFile(path.join(rootDir, '.env'));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'livetalk-demo-'));
const config = loadConfig({
  rootDir,
  env: process.env,
  overrides: {
    port: 0,
    host: '127.0.0.1',
    dataDir,
    idleTimeoutMs: Number(process.env.DEMO_IDLE_TIMEOUT_MS || 5000),
    idleMaxNudges: 1,
    streamCharsPerSec: Number(
      process.env.DEMO_STREAM_CHARS_PER_SEC ||
        process.env.STREAM_CHARS_PER_SEC ||
        24,
    ),
    logEvents: false,
  },
});

fs.rmSync(framesDir, { recursive: true, force: true });
fs.mkdirSync(framesDir, { recursive: true });

const app = createApp({ rootDir, config });
await new Promise((resolve, reject) => {
  app.server.once('error', reject);
  app.server.listen(0, '127.0.0.1', resolve);
});
const address = app.server.address();
const baseUrl = `http://127.0.0.1:${address.port}`;

const browser = process.env.BROWSER_WS_ENDPOINT
  ? await chromium.connect(process.env.BROWSER_WS_ENDPOINT)
  : await chromium.launch({
      executablePath,
      headless: true,
      args: ['--no-sandbox'],
    });

const context = await browser.newContext({
  viewport: { width: 1200, height: 820 },
  deviceScaleFactor: 1,
  locale: 'zh-CN',
});
const page = await context.newPage();
const errors = [];
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(`console: ${message.text()}`);
});
page.on('pageerror', (error) => {
  errors.push(`pageerror: ${error.stack || error.message}`);
});

const frames = [];
let capturing = true;
const captureStart = Date.now();
let frameIndex = 0;

async function captureLoop() {
  while (capturing) {
    const startedAt = Date.now();
    const file = path.join(framesDir, `frame-${String(frameIndex).padStart(4, '0')}.png`);
    await page.screenshot({ path: file, animations: 'allow' });
    frames.push({
      file: path.relative(rootDir, file).replaceAll('\\', '/'),
      offsetMs: startedAt - captureStart,
      width: page.viewportSize().width,
      height: page.viewportSize().height,
    });
    frameIndex += 1;
    const elapsed = Date.now() - startedAt;
    await sleep(Math.max(0, 130 - elapsed));
  }
}

const typeIntoComposer = async (text) => {
  await page.click('#message-input');
  await page.locator('#message-input').pressSequentially(text, { delay: 18 });
};

try {
  console.log(`Provider: ${app.provider.label} · ${app.provider.model}`);
  console.log(`Temp data: ${dataDir}`);

  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  const capturePromise = captureLoop();

  // Fresh data: the client creates a session and the AI opens the call.
  const greetingStart = await page.waitForSelector(
    'article.message[data-trigger="greeting"][data-status="streaming"]',
    { timeout: 20000 },
  );
  if (!greetingStart) throw new Error('greeting did not start');
  const sessionId = await page
    .locator('#tabs .tab.is-active')
    .getAttribute('data-session-id');
  console.log('session:', sessionId);
  await page.waitForSelector(
    'article.message[data-trigger="greeting"][data-status="complete"]',
    { timeout: 30000 },
  );
  await sleep(350);

  // Normal user turn.
  await typeIntoComposer('我想让实时文字对话，更像一通电话。');
  await sleep(300);
  await page.press('#message-input', 'Enter');
  await page.waitForSelector(
    'article.message[data-trigger="reply"][data-status="streaming"]',
    { timeout: 20000 },
  );

  // Interject while the AI is still streaming.
  await typeIntoComposer('先停一下，直接告诉我怎么记录打断位置。');
  await page.waitForFunction(
    () => {
      const node = document.querySelector(
        'article.message[data-trigger="reply"][data-status="streaming"] .message-content',
      );
      return node && node.textContent.length > 18;
    },
    null,
    { timeout: 15000 },
  );
  await sleep(250);
  await page.press('#message-input', 'Enter');
  await page.waitForSelector(
    'article.message--assistant[data-status="interrupted"]',
    { timeout: 15000 },
  );
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('article.message--user')].some((node) =>
        node.textContent.includes('先停一下'),
      ),
    null,
    { timeout: 5000 },
  );
  await page.waitForFunction(
    () => {
      const nodes = [
        ...document.querySelectorAll(
          'article.message--assistant[data-trigger="reply"]',
        ),
      ];
      if (nodes.length < 2) return false;
      return nodes[nodes.length - 1].dataset.status === 'complete';
    },
    null,
    { timeout: 30000 },
  );
  await sleep(350);

  // Idle follow-up (shortened idle timeout for the demo).
  await page.waitForSelector(
    'article.message[data-trigger="idle"][data-status="complete"]',
    { timeout: 30000 },
  );
  await sleep(450);

  // A second independent chat tab, then switch back to show state retention.
  const tabCountBefore = await page.locator('#tabs .tab').count();
  await page.click('#new-chat-btn');
  await page.waitForFunction(
    (count) => document.querySelectorAll('#tabs .tab').length > count,
    tabCountBefore,
    { timeout: 10000 },
  );
  await page.waitForSelector(
    'article.message[data-trigger="greeting"][data-status="streaming"]',
    { timeout: 15000 },
  );
  await sleep(800);
  await page.locator(`#tabs .tab[data-session-id="${sessionId}"]`).click();
  await sleep(900);

  capturing = false;
  await capturePromise;

  if (errors.length) {
    throw new Error(`Browser errors:\n${errors.join('\n')}`);
  }

  fs.writeFileSync(
    path.join(framesDir, 'frames.json'),
    JSON.stringify(
      {
        capturedAt: new Date().toISOString(),
        viewport: { width: 1200, height: 820 },
        provider: {
          kind: app.provider.kind,
          label: app.provider.label,
          model: app.provider.model,
        },
        config: {
          streamCharsPerSec: app.config.streamCharsPerSec,
          idleTimeoutMs: app.config.idleTimeoutMs,
          idleMaxNudges: app.config.idleMaxNudges,
        },
        frames,
      },
      null,
      2,
    ),
    'utf8',
  );
  console.log(`Captured ${frames.length} frames in ${Math.round((Date.now() - captureStart) / 1000)}s.`);
  console.log('Run `python scripts/build-gif.py` to assemble docs/demo.gif.');
} finally {
  capturing = false;
  await context.close();
  if (process.env.BROWSER_WS_ENDPOINT) {
    // Do not close a shared browser server owned by another process.
    await browser.close().catch(() => {});
  } else {
    await browser.close().catch(() => {});
  }
  await app.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
