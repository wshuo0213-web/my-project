import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const outDir = path.join(rootDir, 'docs', 'qa');
fs.mkdirSync(outDir, { recursive: true });

const executablePath =
  process.env.CHROME_PATH ||
  'C:/Program Files/Google/Chrome/Application/chrome.exe';
const baseUrl = process.env.APP_URL || 'http://127.0.0.1:3100';

const browser = process.env.BROWSER_WS_ENDPOINT
  ? await chromium.connect(process.env.BROWSER_WS_ENDPOINT)
  : await chromium.launch({
      executablePath,
      headless: true,
      args: ['--no-sandbox'],
    });

const context = await browser.newContext({
  viewport: { width: 1280, height: 900 },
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

const shot = async (name) => {
  await page.screenshot({ path: path.join(outDir, `${name}.png`) });
  console.log(`[shot] ${name}`);
};

const messageState = async () =>
  page.evaluate(() => {
    const articles = [...document.querySelectorAll('article.message')];
    return articles.map((article) => ({
      role: article.classList.contains('message--assistant') ? 'assistant' : 'user',
      trigger: article.dataset.trigger,
      status: article.dataset.status,
      text: article.querySelector('.message-content')?.textContent || '',
      note: article.querySelector('.interruption-note')?.textContent || '',
    }));
  });

try {
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#new-chat-btn:not([disabled])', { timeout: 15000 });
  await page.waitForTimeout(300);

  // --- 1. Create a fresh session and watch the AI greeting stream ----------
  const tabsBefore = await page.locator('#tabs .tab').count();
  await page.click('#new-chat-btn');
  await page.waitForFunction(
    (count) => document.querySelectorAll('#tabs .tab').length > count,
    tabsBefore,
    { timeout: 10000 },
  );
  await page.waitForSelector(
    'article.message[data-trigger="greeting"][data-status="streaming"]',
    { timeout: 10000 },
  );
  const sessionId = await page
    .locator('#tabs .tab.is-active')
    .getAttribute('data-session-id');
  console.log('new session:', sessionId);
  await page.waitForSelector('.typing-bar:not([hidden])', { timeout: 3000 });
  console.log('send label while generating:', await page.locator('#send-label').innerText());
  await shot('01-greeting-streaming');
  await page.waitForSelector(
    'article.message[data-trigger="greeting"][data-status="complete"]',
    { timeout: 15000 },
  );

  // --- 2. Send a message and wait for the slow streaming reply -------------
  const firstPrompt = '你好，我想聊聊怎么让实时对话更自然。';
  await page.fill('#message-input', firstPrompt);
  await page.press('#message-input', 'Enter');
  await page.waitForSelector('article.message--user', { timeout: 5000 });
  await page.waitForSelector(
    'article.message[data-trigger="reply"][data-status="streaming"]',
    { timeout: 10000 },
  );
  await page.waitForFunction(
    () => {
      const node = document.querySelector(
        'article.message[data-trigger="reply"][data-status="streaming"] .message-content',
      );
      return node && node.textContent.length > 12;
    },
    null,
    { timeout: 8000 },
  );
  await shot('02-reply-streaming');
  const streamingText = await page
    .locator('article.message[data-trigger="reply"][data-status="streaming"] .message-content')
    .innerText();
  console.log('reply partial length:', streamingText.length);

  // --- 3. Interrupt by sending another message while streaming -------------
  const interruptPrompt = '先停一下，我想换个方向聊。';
  await page.fill('#message-input', interruptPrompt);
  await page.press('#message-input', 'Enter');
  await page.waitForSelector('article.message--assistant[data-status="interrupted"]', {
    timeout: 8000,
  });
  await shot('03-interrupted');

  const interrupted = await page
    .locator('article.message--assistant[data-status="interrupted"]')
    .first()
    .evaluate((node) => ({
      text: node.querySelector('.message-content')?.textContent || '',
      note: node.querySelector('.interruption-note')?.textContent || '',
      badge: node.querySelector('.badge--interrupted')?.textContent || '',
    }));
  console.log('interrupted note:', interrupted.note);
  if (!interrupted.note.includes('已打断')) {
    throw new Error('Interruption note missing 已打断');
  }
  if (!interrupted.note.includes('断点')) {
    throw new Error('Interruption note missing breakpoint detail');
  }

  // The new reply should acknowledge the interruption and complete.
  await page.waitForFunction(
    () => {
      const nodes = [...document.querySelectorAll('article.message--assistant[data-trigger="reply"]')];
      if (nodes.length < 2) return false;
      const last = nodes[nodes.length - 1];
      return last.dataset.status === 'complete' && last.dataset.trigger === 'reply';
    },
    null,
    { timeout: 15000 },
  );
  let states = await messageState();
  const lastReply = states.filter((item) => item.role === 'assistant').at(-1);
  console.log('post-interrupt reply:', lastReply.text);
  if (!/停|打断/.test(lastReply.text)) {
    throw new Error('New reply did not acknowledge the interruption');
  }
  await shot('04-after-interruption');

  // --- 4. Idle follow-up ---------------------------------------------------
  await page.waitForSelector('article.message[data-trigger="idle"][data-status="complete"]', {
    timeout: 25000,
  });
  const idleText = await page
    .locator('article.message[data-trigger="idle"] .message-content')
    .last()
    .innerText();
  console.log('idle follow-up:', idleText);
  if (!/还在吗/.test(idleText)) throw new Error('Idle follow-up missing 还在吗');
  await shot('05-idle-follow-up');

  // --- 5. Second chat tab; switching keeps both histories -----------------
  const tabsBeforeSecond = await page.locator('#tabs .tab').count();
  await page.click('#new-chat-btn');
  await page.waitForFunction(
    (count) => document.querySelectorAll('#tabs .tab').length > count,
    tabsBeforeSecond,
    { timeout: 10000 },
  );
  await page.waitForSelector(
    'article.message[data-trigger="greeting"][data-status="complete"]',
    { timeout: 15000 },
  );
  await shot('06-second-session');

  await page
    .locator(`#tabs .tab[data-session-id="${sessionId}"]`)
    .click();
  await page.waitForSelector('article.message[data-trigger="idle"]', {
    timeout: 5000,
  });
  await shot('07-multi-tabs-and-history');

  // --- 6. Refresh restores the active session and all tabs ----------------
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#new-chat-btn:not([disabled])', { timeout: 15000 });
  await page.waitForSelector('article.message[data-trigger="idle"]', {
    timeout: 10000,
  });
  await page.waitForFunction(
    () => document.querySelectorAll('#tabs .tab').length >= 2,
    null,
    { timeout: 5000 },
  );
  states = await messageState();
  console.log('messages after reload:', states.length);
  if (!states.some((item) => item.status === 'interrupted')) {
    throw new Error('Interrupted message was not restored after reload');
  }
  await shot('08-reload-restored');

  // --- 7. Theme toggle ------------------------------------------------------
  await page.click('#theme-toggle');
  await page.waitForFunction(
    () => document.documentElement.dataset.theme === 'light',
    null,
    { timeout: 3000 },
  );
  await shot('09-light-theme');
  await page.click('#theme-toggle');
  await page.waitForFunction(
    () => document.documentElement.dataset.theme === 'dark',
    null,
    { timeout: 3000 },
  );

  const finalTabs = await page.locator('#tabs .tab').count();
  console.log('final tab count:', finalTabs);
  console.log('connection:', await page.locator('#connection-text').innerText());

  if (errors.length) {
    throw new Error(`Browser errors:\n${errors.join('\n')}`);
  }
  console.log('UI QA passed.');
} finally {
  await context.close();
  if (!process.env.BROWSER_WS_ENDPOINT) await browser.close();
  else process.exit(0);
}
