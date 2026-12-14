import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { WebSocket } from 'ws';

import { createProvider } from '../server/ai.js';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { SessionStore } from '../server/store.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

function makeDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'livetalk-test-'));
}

function makeConfig(overrides = {}) {
  const dataDir = makeDataDir();
  const config = loadConfig({
    rootDir,
    env: {
      AI_PROVIDER: 'mock',
      AI_API_KEY: '',
      STREAM_CHARS_PER_SEC: '100',
      IDLE_TIMEOUT_MS: '500',
      IDLE_MAX_NUDGES: '1',
      HEARTBEAT_MS: '60000',
      LOG_EVENTS: 'false',
    },
    overrides: {
      host: '127.0.0.1',
      port: 0,
      dataDir,
      ...overrides,
    },
  });
  return { config, dataDir };
}

async function startApp(config) {
  const app = createApp({ rootDir, config });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const address = app.server.address();
  const wsUrl = `ws://127.0.0.1:${address.port}/ws`;
  return { app, wsUrl, port: address.port };
}

class TestClient {
  constructor(url) {
    this.events = [];
    this.history = [];
    this.waiters = [];
    this.ws = new WebSocket(url);
    this.opened = new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
    this.ws.on('message', (raw) => {
      const event = JSON.parse(raw.toString('utf8'));
      this.events.push(event);
      this.history.push(event);
      this.drain();
    });
  }

  async open() {
    await this.opened;
    return this;
  }

  drain() {
    for (let i = 0; i < this.waiters.length; i += 1) {
      const waiter = this.waiters[i];
      const index = this.events.findIndex(waiter.predicate);
      if (index === -1) continue;
      const [event] = this.events.splice(index, 1);
      clearTimeout(waiter.timer);
      this.waiters.splice(i, 1);
      i -= 1;
      waiter.resolve(event);
    }
  }

  waitFor(predicate, label = 'event', timeoutMs = 8000) {
    const index = this.events.findIndex(predicate);
    if (index !== -1) {
      return Promise.resolve(this.events.splice(index, 1)[0]);
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((entry) => entry !== waiter);
          reject(new Error(`Timed out waiting for ${label}`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  send(payload) {
    this.ws.send(JSON.stringify(payload));
  }

  close() {
    return new Promise((resolve) => {
      if (this.ws.readyState === WebSocket.CLOSED) {
        resolve();
        return;
      }
      this.ws.once('close', resolve);
      this.ws.close();
    });
  }
}

async function waitForDone(client, messageId) {
  return client.waitFor(
    (event) =>
      event.type === 'assistant:done' && event.messageId === messageId,
    `assistant done ${messageId}`,
  );
}

test('AI opens, streams slowly, supports interruption and idle follow-up', { timeout: 30000 }, async () => {
  const { config, dataDir } = makeConfig();
  const { app, wsUrl } = await startApp(config);
  const client = await new TestClient(wsUrl).open();

  try {
    const hello = await client.waitFor((event) => event.type === 'hello', 'hello');
    assert.deepEqual(hello.sessions, []);
    assert.equal(hello.config.provider.kind, 'mock');

    client.send({ type: 'session:create' });
    const created = await client.waitFor(
      (event) => event.type === 'session:created',
      'session created',
    );
    const sessionId = created.session.id;
    assert.equal(created.session.title, '新对话');

    const greetingStart = await client.waitFor(
      (event) =>
        event.type === 'assistant:start' && event.trigger === 'greeting',
      'greeting start',
    );
    assert.equal(greetingStart.message.role, 'assistant');
    assert.equal(greetingStart.message.status, 'streaming');
    assert.ok(greetingStart.message.id);

    const generatingUpdate = await client.waitFor(
      (event) =>
        event.type === 'session:updated' &&
        event.sessionId === sessionId &&
        event.session?.generating === true,
      'generating=true session update',
    );
    assert.equal(generatingUpdate.session.generating, true);

    const greetingDone = await waitForDone(client, greetingStart.message.id);
    assert.match(greetingDone.message.content, /你好/);
    assert.equal(greetingDone.message.status, 'complete');
    assert.equal(
      client.history.filter((event) => event.type === 'assistant:start').length,
      1,
      'the first turn must be an AI greeting',
    );

    client.send({
      type: 'message:send',
      sessionId,
      text: '我想聊聊实时打断的设计',
    });
    const userMessage = await client.waitFor(
      (event) =>
        event.type === 'user:message' &&
        event.message.content === '我想聊聊实时打断的设计',
      'user message echo',
    );
    assert.equal(userMessage.title, '我想聊聊实时打断的设计');

    const replyStart = await client.waitFor(
      (event) => event.type === 'assistant:start' && event.trigger === 'reply',
      'reply start',
    );
    const firstDelta = await client.waitFor(
      (event) =>
        event.type === 'assistant:delta' &&
        event.messageId === replyStart.message.id,
      'first reply delta',
    );
    assert.ok(firstDelta.delta.length > 0);

    // Interrupt while the reply is still streaming.
    client.send({
      type: 'message:send',
      sessionId,
      text: '先停一下，我想换个方向。',
    });

    const interrupted = await client.waitFor(
      (event) =>
        event.type === 'assistant:interrupted' &&
        event.messageId === replyStart.message.id,
      'assistant interrupted',
    );
    const interruptingUser = await client.waitFor(
      (event) =>
        event.type === 'user:message' &&
        event.message.content === '先停一下，我想换个方向。',
      'interrupting user message',
    );

    assert.equal(interrupted.message.status, 'interrupted');
    assert.equal(interrupted.message.interruptedBy, interruptingUser.message.id);
    assert.ok(interrupted.message.interruptedChars > 0);
    assert.equal(
      interrupted.message.interruptedAt,
      interrupted.message.content.length,
    );
    assert.ok(
      Number.isInteger(interrupted.message.interruptedSentenceIndex) &&
        interrupted.message.interruptedSentenceIndex >= 1,
    );

    const replyAfterInterrupt = await client.waitFor(
      (event) =>
        event.type === 'assistant:start' &&
        event.trigger === 'reply' &&
        event.message.id !== replyStart.message.id,
      'reply after interruption',
    );
    const replyAfterInterruptDone = await waitForDone(
      client,
      replyAfterInterrupt.message.id,
    );
    assert.match(replyAfterInterruptDone.message.content, /打断/);
    assert.match(replyAfterInterruptDone.message.content, /停下来/);
    assert.equal(replyAfterInterruptDone.message.status, 'complete');

    assert.equal(
      client.history.filter(
        (event) =>
          event.type === 'user:message' &&
          event.message.content === '我想聊聊实时打断的设计',
      ).length,
      1,
      'user messages must not be duplicated by the server',
    );
    assert.equal(
      client.history.filter(
        (event) =>
          event.type === 'user:message' &&
          event.message.content === '先停一下，我想换个方向。',
      ).length,
      1,
    );

    // Idle detection: the server should speak first after a quiet period.
    const idleStart = await client.waitFor(
      (event) =>
        event.type === 'assistant:start' && event.trigger === 'idle',
      'idle follow-up start',
      6000,
    );
    const idleDone = await waitForDone(client, idleStart.message.id);
    assert.match(idleDone.message.content, /还在吗/);

    const stored = new SessionStore(dataDir);
    const savedSession = stored.get(sessionId);
    assert.ok(savedSession.messages.length >= 5);
    assert.equal(savedSession.messages[0].role, 'assistant');
    assert.equal(savedSession.messages[0].trigger, 'greeting');

    const savedInterrupted = savedSession.messages.find(
      (message) => message.id === replyStart.message.id,
    );
    assert.equal(savedInterrupted.status, 'interrupted');
    assert.equal(savedInterrupted.interruptedBy, interruptingUser.message.id);
    assert.ok(savedInterrupted.interruptedChars > 0);
    assert.equal(savedSession.messages.at(-1).trigger, 'idle');
  } finally {
    await client.close();
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('OpenAI-compatible provider parses fragmented SSE chunks', async () => {
  let capturedRequest = null;
  const ssePayload =
    'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n' +
    'data: {"choices":[{"delta":{"content":"，世界！"}}]}\n\n' +
    'data: [DONE]\n\n';
  const sseServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    capturedRequest = {
      url: req.url,
      headers: req.headers,
      body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
    };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    // Deliberately split an SSE line across writes to exercise buffering.
    for (let i = 0; i < ssePayload.length; i += 13) {
      res.write(ssePayload.slice(i, i + 13));
    }
    res.end();
  });
  await new Promise((resolve) => sseServer.listen(0, '127.0.0.1', resolve));
  const address = sseServer.address();

  try {
    const config = loadConfig({
      rootDir,
      env: {
        AI_PROVIDER: 'openai',
        AI_API_KEY: 'test-key',
        AI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
        AI_MODEL: 'test-model',
        LOG_EVENTS: 'false',
      },
      overrides: { dataDir: makeDataDir() },
    });
    const provider = createProvider(config);
    assert.equal(provider.kind, 'openai');
    let streamed = '';
    for await (const chunk of provider.stream(
      [
        { role: 'system', content: 'system prompt' },
        { role: 'user', content: 'hello' },
      ],
      { trigger: 'reply', meta: {} },
    )) {
      streamed += chunk;
    }
    assert.equal(streamed, '你好，世界！');
    assert.equal(capturedRequest.url, '/v1/chat/completions');
    assert.equal(capturedRequest.headers.authorization, 'Bearer test-key');
    assert.equal(capturedRequest.body.model, 'test-model');
    assert.equal(capturedRequest.body.stream, true);
    assert.equal(capturedRequest.body.messages[0].content, 'system prompt');
  } finally {
    await new Promise((resolve) => sseServer.close(resolve));
  }
});

test('the store creates a missing data directory and saves sessions', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'livetalk-store-test-'));
  const dataDir = path.join(base, 'nested', 'data');
  try {
    const store = new SessionStore(dataDir);
    const session = store.createSession();
    assert.ok(fs.existsSync(path.join(dataDir, 'store.json')));
    const reloaded = new SessionStore(dataDir);
    assert.equal(reloaded.get(session.id).id, session.id);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('conversation history survives a server restart', { timeout: 30000 }, async () => {
  const { config, dataDir } = makeConfig({
    STREAM_CHARS_PER_SEC: '500',
    IDLE_MAX_NUDGES: '0',
  });
  const first = await startApp(config);
  const client = await new TestClient(first.wsUrl).open();
  let sessionId;
  let replyMessageId;

  try {
    await client.waitFor((event) => event.type === 'hello', 'hello');
    client.send({ type: 'session:create' });
    const created = await client.waitFor(
      (event) => event.type === 'session:created',
      'session created',
    );
    sessionId = created.session.id;

    const greetingStart = await client.waitFor(
      (event) =>
        event.type === 'assistant:start' && event.trigger === 'greeting',
      'greeting start',
    );
    await waitForDone(client, greetingStart.message.id);

    client.send({ type: 'message:send', sessionId, text: '请记住这句话：历史会保留。' });
    await client.waitFor(
      (event) => event.type === 'user:message',
      'user message',
    );
    const replyStart = await client.waitFor(
      (event) =>
        event.type === 'assistant:start' && event.trigger === 'reply',
      'reply start',
    );
    replyMessageId = replyStart.message.id;
    const replyDone = await waitForDone(client, replyMessageId);
    assert.match(replyDone.message.content, /历史会保留/);
  } finally {
    await client.close();
    await first.app.close();
  }

  const second = await startApp(config);
  const client2 = await new TestClient(second.wsUrl).open();
  try {
    const hello = await client2.waitFor(
      (event) => event.type === 'hello',
      'hello after restart',
    );
    assert.ok(
      hello.sessions.some((session) => session.id === sessionId),
      'session should be listed after restart',
    );

    client2.send({
      type: 'client:sync',
      sessionIds: [sessionId],
      activeSessionId: sessionId,
    });
    const snapshot = await client2.waitFor(
      (event) =>
        event.type === 'session:snapshot' && event.session.id === sessionId,
      'session snapshot after restart',
    );
    assert.ok(snapshot.session.messages.length >= 3);
    assert.equal(snapshot.session.messages[0].trigger, 'greeting');
    assert.ok(
      snapshot.session.messages.some(
        (message) => message.id === replyMessageId && message.status === 'complete',
      ),
      'completed AI reply should survive restart',
    );
    assert.ok(
      snapshot.session.messages.some(
        (message) =>
          message.role === 'user' &&
          message.content === '请记住这句话：历史会保留。',
      ),
    );
  } finally {
    await client2.close();
    await second.app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
