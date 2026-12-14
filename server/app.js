import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import { WebSocketServer } from 'ws';

import { createProvider } from './ai.js';
import { loadConfig } from './config.js';
import { buildMessages } from './prompt.js';
import { SessionStore } from './store.js';
import {
  analyzeInterruption,
  deriveTitle,
  newId,
} from './text.js';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

const STREAM_TICK_MS = 50;
const WS_OPEN = 1;

export function createApp({
  rootDir = process.cwd(),
  config = loadConfig({ rootDir }),
  provider = null,
  store = null,
} = {}) {
  const appConfig = { ...config };
  const sessionStore = store || new SessionStore(appConfig.dataDir);
  const ai = provider || createProvider(appConfig);

  const log = appConfig.logEvents
    ? (...args) => console.log(new Date().toISOString(), ...args)
    : () => {};

  /** sessionId -> Set<WebSocket> */
  const subscribers = new Map();
  /** sessionId -> active run */
  const activeRuns = new Map();
  /** sessionId -> Timeout */
  const idleTimers = new Map();
  /** all connected WebSockets */
  const connections = new Set();

  let closed = false;

  function publicConfig() {
    return {
      streamCharsPerSec: appConfig.streamCharsPerSec,
      idleTimeoutMs: appConfig.idleTimeoutMs,
      idleMaxNudges: appConfig.idleMaxNudges,
      maxUserChars: appConfig.maxUserChars,
      provider: {
        kind: ai.kind,
        label: ai.label,
        model: ai.model,
      },
    };
  }

  function send(ws, payload) {
    if (ws.readyState !== WS_OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch (error) {
      log(`[ws] send failed: ${error.message}`);
    }
  }

  function sendError(ws, message, { code = 'error', sessionId = null } = {}) {
    send(ws, { type: 'error', code, message, sessionId });
  }

  function broadcast(sessionId, payload) {
    const targets = subscribers.get(sessionId);
    if (!targets || targets.size === 0) return;
    const data = JSON.stringify(payload);
    for (const ws of targets) {
      if (ws.readyState !== WS_OPEN) continue;
      try {
        ws.send(data);
      } catch {
        // The close handler will clean this connection up.
      }
    }
  }

  function subscribe(ws, sessionId) {
    if (!sessionStore.get(sessionId)) return false;
    ws.subscriptions.add(sessionId);
    let targets = subscribers.get(sessionId);
    if (!targets) {
      targets = new Set();
      subscribers.set(sessionId, targets);
    }
    targets.add(ws);
    return true;
  }

  function cleanupConnection(ws) {
    connections.delete(ws);
    for (const sessionId of ws.subscriptions) {
      const targets = subscribers.get(sessionId);
      if (!targets) continue;
      targets.delete(ws);
      if (targets.size === 0) subscribers.delete(sessionId);
    }
    ws.subscriptions.clear();
  }

  function isActiveSession(sessionId) {
    for (const ws of connections) {
      if (ws.activeSessionId === sessionId) return true;
    }
    return false;
  }

  function hasSubscribers(sessionId) {
    return (subscribers.get(sessionId)?.size || 0) > 0;
  }

  function clearIdleTimer(sessionId) {
    const timer = idleTimers.get(sessionId);
    if (!timer) return;
    clearTimeout(timer);
    idleTimers.delete(sessionId);
  }

  function scheduleIdle(session) {
    clearIdleTimer(session.id);
    if (closed) return;
    if (!hasSubscribers(session.id)) return;
    if (!isActiveSession(session.id)) return;
    if (activeRuns.has(session.id)) return;
    if (session.idleNudges >= appConfig.idleMaxNudges) return;

    const last = session.messages[session.messages.length - 1];
    // Only follow up after a fully completed assistant turn. An interrupted
    // or errored turn waits for the user's next move instead of speaking over it.
    if (!last || last.role !== 'assistant' || last.status !== 'complete') return;

    const timer = setTimeout(() => {
      idleTimers.delete(session.id);
      fireIdle(session.id);
    }, appConfig.idleTimeoutMs);
    timer.unref?.();
    idleTimers.set(session.id, timer);
  }

  function fireIdle(sessionId) {
    if (closed) return;
    const session = sessionStore.get(sessionId);
    if (!session) return;
    if (!hasSubscribers(sessionId) || !isActiveSession(sessionId)) return;
    if (activeRuns.has(sessionId)) return;
    if (session.idleNudges >= appConfig.idleMaxNudges) return;

    const last = session.messages[session.messages.length - 1];
    if (!last || last.role !== 'assistant' || last.status !== 'complete') return;

    session.idleNudges += 1;
    sessionStore.save();
    const idleSeconds = Math.round(appConfig.idleTimeoutMs / 1000);
    log(
      `[idle] session ${session.id}: no user input for ${idleSeconds}s, sending follow-up (${session.idleNudges}/${appConfig.idleMaxNudges})`,
    );

    const messages = buildMessages(session, {
      trigger: 'idle',
      idleSeconds,
    });
    startAssistantRun(session, {
      trigger: 'idle',
      messages,
      meta: {
        trigger: 'idle',
        idleSeconds,
        turn: countUserTurns(session),
        afterIdle: last.trigger === 'idle',
      },
    });
  }

  function countUserTurns(session) {
    return session.messages.filter((message) => message.role === 'user').length;
  }

  function broadcastSessionUpdated(session) {
    broadcast(session.id, {
      type: 'session:updated',
      sessionId: session.id,
      session: {
        id: session.id,
        title: session.title,
        updatedAt: session.updatedAt,
        messageCount: session.messages.length,
        generating: activeRuns.has(session.id),
      },
    });
  }

  function interruptActiveRun(session, { byMessageId = null, reason = 'user-interrupt' } = {}) {
    const run = activeRuns.get(session.id);
    if (!run) return null;

    run.cancelled = true;
    clearInterval(run.timer);
    activeRuns.delete(session.id);
    try {
      run.controller.abort();
    } catch {
      // Ignore.
    }

    const message = run.message;
    if (message.status === 'streaming') {
      const info = analyzeInterruption(message.content);
      Object.assign(message, info, {
        status: 'interrupted',
        interruptedBy: byMessageId,
        interruptedReason: reason,
        finishedAt: new Date().toISOString(),
        error: null,
      });
      session.updatedAt = message.finishedAt;
      run.buffer = '';
      sessionStore.save();
      broadcast(session.id, {
        type: 'assistant:interrupted',
        sessionId: session.id,
        messageId: message.id,
        message: structuredClone(message),
      });
      log(
        `[turn] session ${session.id}: assistant ${message.id} interrupted at ${message.interruptedChars} chars (${reason})`,
      );
    }

    return message;
  }

  function startAssistantRun(session, { trigger, messages, meta = {} }) {
    if (closed) return null;

    clearIdleTimer(session.id);
    if (activeRuns.has(session.id)) {
      interruptActiveRun(session, { byMessageId: null, reason: 'replaced' });
    }

    const now = new Date().toISOString();
    const message = {
      id: newId('m'),
      role: 'assistant',
      content: '',
      createdAt: now,
      finishedAt: null,
      status: 'streaming',
      trigger,
      error: null,
      interruptedAt: null,
      interruptedChars: null,
      interruptedSentence: null,
      interruptedSentenceStart: null,
      interruptedSentenceIndex: null,
      interruptedAtSentenceBoundary: null,
      interruptedBy: null,
      interruptedReason: null,
      meta: {
        provider: ai.kind,
        model: ai.model,
      },
    };

    session.messages.push(message);
    session.updatedAt = now;
    sessionStore.save();

    const controller = new AbortController();
    const run = {
      sessionId: session.id,
      message,
      controller,
      cancelled: false,
      providerDone: false,
      buffer: '',
      paceCredit: 0,
      error: null,
      timer: null,
      lastPersistAt: Date.now(),
    };
    // Mark the run active before broadcasting so session:updated reports
    // generating=true (the frontend uses it for the typing indicator and the
    // "插话" send-button state).
    activeRuns.set(session.id, run);

    broadcast(session.id, {
      type: 'assistant:start',
      sessionId: session.id,
      message: structuredClone(message),
      trigger,
    });
    broadcastSessionUpdated(session);
    log(`[turn] session ${session.id}: assistant ${message.id} started (${trigger})`);

    run.timer = setInterval(() => pumpRun(run), STREAM_TICK_MS);

    (async () => {
      try {
        for await (const chunk of ai.stream(messages, {
          signal: controller.signal,
          trigger,
          meta,
        })) {
          if (run.cancelled) break;
          if (typeof chunk === 'string' && chunk.length > 0) {
            run.buffer += chunk;
          }
        }
        if (!run.cancelled) run.providerDone = true;
      } catch (error) {
        if (!run.cancelled) {
          run.error = error;
          run.providerDone = true;
        }
      }
    })();

    return message;
  }

  function pumpRun(run) {
    if (run.cancelled || closed) return;
    const session = sessionStore.get(run.sessionId);
    if (!session || session.messages[session.messages.length - 1]?.id !== run.message.id) {
      // Session was deleted, or the message is no longer the tail.
      return;
    }

    try {
      const rate = (appConfig.streamCharsPerSec * STREAM_TICK_MS) / 1000;

      if (run.buffer.length > 0) {
        // Allow a little carry-over across ticks so the average rate matches
        // STREAM_CHARS_PER_SEC. Credit resets while waiting for the model.
        run.paceCredit = Math.min(
          run.paceCredit + rate,
          Math.max(1, rate * 2),
        );
        const pending = Array.from(run.buffer);
        const take = Math.min(Math.floor(run.paceCredit), pending.length);
        if (take > 0) {
          const delta = pending.slice(0, take).join('');
          run.buffer = pending.slice(take).join('');
          run.paceCredit -= take;
          run.message.content += delta;
          broadcast(session.id, {
            type: 'assistant:delta',
            sessionId: session.id,
            messageId: run.message.id,
            delta,
          });

          const now = Date.now();
          if (now - run.lastPersistAt > 1000) {
            session.updatedAt = new Date(now).toISOString();
            sessionStore.save();
            run.lastPersistAt = now;
          }
        }
      } else {
        // Do not accumulate a burst while waiting for the model's first chunk.
        run.paceCredit = 0;
      }

      if (run.providerDone && run.buffer.length === 0) {
        finalizeRun(session, run);
      }
    } catch (error) {
      run.error = error;
      run.providerDone = true;
      run.buffer = '';
      finalizeRun(session, run);
    }
  }

  function finalizeRun(session, run) {
    if (run.cancelled || closed) return;
    if (!activeRuns.has(session.id)) return;

    clearInterval(run.timer);
    activeRuns.delete(session.id);

    const message = run.message;
    const now = new Date().toISOString();
    message.finishedAt = now;
    session.updatedAt = now;

    if (!run.error && !message.content.trim()) {
      run.error = new Error('AI provider returned an empty reply');
    }

    if (run.error) {
      message.status = 'error';
      message.error = 'AI 服务暂时不可用，请稍后重试。';
      if (!message.content.trim()) {
        message.content = '抱歉，我刚才没能生成回复。请检查 AI 配置后再试一次。';
      }
      sessionStore.save();
      broadcast(session.id, {
        type: 'assistant:error',
        sessionId: session.id,
        messageId: message.id,
        message: structuredClone(message),
      });
      log(
        `[turn] session ${session.id}: assistant ${message.id} failed: ${run.error.message}`,
      );
      return;
    }

    message.status = 'complete';
    sessionStore.save();
    broadcast(session.id, {
      type: 'assistant:done',
      sessionId: session.id,
      messageId: message.id,
      message: structuredClone(message),
    });
    log(
      `[turn] session ${session.id}: assistant ${message.id} complete (${message.content.length} chars)`,
    );
    scheduleIdle(session);
  }

  function latestAssistant(session) {
    for (let i = session.messages.length - 1; i >= 0; i -= 1) {
      if (session.messages[i].role === 'assistant') return session.messages[i];
    }
    return null;
  }

  function replyMeta(session, userText) {
    const assistant = latestAssistant(session);
    const interruption =
      assistant?.status === 'interrupted'
        ? {
            interruptedChars: assistant.interruptedChars,
            interruptedSentence: assistant.interruptedSentence,
            interruptedSentenceIndex: assistant.interruptedSentenceIndex,
            interruptedAtSentenceBoundary:
              assistant.interruptedAtSentenceBoundary,
          }
        : null;
    return {
      trigger: 'reply',
      userText,
      turn: countUserTurns(session),
      afterIdle: assistant?.trigger === 'idle' && assistant.status === 'complete',
      interruption,
    };
  }

  function handleUserMessage(ws, msg) {
    const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
    const session = sessionStore.get(sessionId);
    if (!session) {
      sendError(ws, '会话不存在或已被删除。', { code: 'session_not_found', sessionId });
      return;
    }

    const text = typeof msg.text === 'string' ? msg.text.trim() : '';
    if (!text) {
      sendError(ws, '消息不能为空。', { code: 'empty_message', sessionId });
      return;
    }
    if (text.length > appConfig.maxUserChars) {
      sendError(ws, `消息太长，请控制在 ${appConfig.maxUserChars} 个字符以内。`, {
        code: 'message_too_long',
        sessionId,
      });
      return;
    }

    subscribe(ws, sessionId);
    ws.activeSessionId = sessionId;

    clearIdleTimer(sessionId);
    session.idleNudges = 0;

    const now = new Date().toISOString();
    const userMessage = {
      id: newId('m'),
      role: 'user',
      content: text,
      createdAt: now,
      status: 'complete',
    };

    // Stop the in-flight assistant reply first. Everything that was actually
    // shown to the user is kept; un-emitted buffered content is discarded.
    interruptActiveRun(session, {
      byMessageId: userMessage.id,
      reason: 'user-interrupt',
    });

    session.messages.push(userMessage);
    session.updatedAt = now;

    let titleChanged = false;
    if (session.title === '新对话') {
      session.title = deriveTitle(text);
      titleChanged = true;
    }

    sessionStore.save();
    broadcast(session.id, {
      type: 'user:message',
      sessionId,
      message: structuredClone(userMessage),
      title: session.title,
    });
    if (titleChanged) {
      broadcastSessionUpdated(session);
    } else {
      broadcast(session.id, {
        type: 'session:updated',
        sessionId: session.id,
        session: {
          id: session.id,
          title: session.title,
          updatedAt: session.updatedAt,
          messageCount: session.messages.length,
          generating: activeRuns.has(session.id),
        },
      });
    }

    const messages = buildMessages(session, { trigger: 'reply' });
    startAssistantRun(session, {
      trigger: 'reply',
      messages,
      meta: replyMeta(session, text),
    });
  }

  function handleDeleteSession(ws, sessionId) {
    const session = sessionStore.get(sessionId);
    if (!session) {
      sendError(ws, '会话不存在或已被删除。', { code: 'session_not_found', sessionId });
      return;
    }

    clearIdleTimer(sessionId);
    const run = activeRuns.get(sessionId);
    if (run) {
      run.cancelled = true;
      clearInterval(run.timer);
      activeRuns.delete(sessionId);
      try {
        run.controller.abort();
      } catch {
        // Ignore.
      }
    }

    for (const connection of connections) {
      connection.subscriptions.delete(sessionId);
      if (connection.activeSessionId === sessionId) {
        connection.activeSessionId = null;
      }
    }
    subscribers.delete(sessionId);
    sessionStore.remove(sessionId);

    for (const connection of connections) {
      send(connection, { type: 'session:deleted', sessionId });
    }
    log(`[session] deleted ${sessionId}`);
  }

  async function handleClientMessage(ws, msg) {
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'client:sync': {
        const ids = Array.isArray(msg.sessionIds)
          ? msg.sessionIds.filter((id) => typeof id === 'string').slice(0, 500)
          : [];
        for (const id of ids) {
          const session = sessionStore.get(id);
          if (!session) continue;
          subscribe(ws, id);
          send(ws, {
            type: 'session:snapshot',
            session: structuredClone(session),
            generating: activeRuns.has(id),
          });
        }
        if (
          typeof msg.activeSessionId === 'string' &&
          sessionStore.get(msg.activeSessionId)
        ) {
          if (!ws.subscriptions.has(msg.activeSessionId)) {
            subscribe(ws, msg.activeSessionId);
          }
          ws.activeSessionId = msg.activeSessionId;
          scheduleIdle(sessionStore.get(msg.activeSessionId));
        }
        send(ws, { type: 'sync:done' });
        break;
      }

      case 'session:create': {
        const session = sessionStore.createSession();
        subscribe(ws, session.id);
        ws.activeSessionId = session.id;
        send(ws, {
          type: 'session:created',
          session: structuredClone(session),
        });
        log(`[session] created ${session.id}`);

        const messages = buildMessages(session, { trigger: 'greeting' });
        startAssistantRun(session, {
          trigger: 'greeting',
          messages,
          meta: {
            trigger: 'greeting',
            turn: 0,
          },
        });
        break;
      }

      case 'session:select': {
        if (
          typeof msg.sessionId !== 'string' ||
          !sessionStore.get(msg.sessionId)
        ) {
          sendError(ws, '会话不存在。', {
            code: 'session_not_found',
            sessionId: msg.sessionId || null,
          });
          break;
        }
        if (!ws.subscriptions.has(msg.sessionId)) {
          subscribe(ws, msg.sessionId);
        }
        ws.activeSessionId = msg.sessionId;
        scheduleIdle(sessionStore.get(msg.sessionId));
        break;
      }

      case 'session:delete': {
        handleDeleteSession(ws, msg.sessionId);
        break;
      }

      case 'message:send': {
        handleUserMessage(ws, msg);
        break;
      }

      case 'ping': {
        send(ws, { type: 'pong', serverTime: new Date().toISOString() });
        break;
      }

      default:
        sendError(ws, `未知的消息类型：${msg.type}`, { code: 'unknown_type' });
    }
  }

  function handleConnection(ws) {
    ws.isAlive = true;
    ws.subscriptions = new Set();
    ws.activeSessionId = null;
    connections.add(ws);
    log(`[ws] client connected (${connections.size} open)`);

    ws.on('pong', () => {
      ws.isAlive = true;
    });
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        sendError(ws, '消息格式不是有效的 JSON。', { code: 'invalid_json' });
        return;
      }
      handleClientMessage(ws, msg).catch((error) => {
        log(`[ws] message handler failed: ${error.stack || error.message}`);
        sendError(ws, '服务端处理消息时出错，请稍后重试。', {
          code: 'server_error',
          sessionId: msg?.sessionId || null,
        });
      });
    });
    ws.on('close', () => {
      cleanupConnection(ws);
      log(`[ws] client disconnected (${connections.size} open)`);
    });
    ws.on('error', (error) => {
      log(`[ws] socket error: ${error.message}`);
    });

    const summaries = sessionStore.listSummaries().map((summary) => ({
      ...summary,
      generating: activeRuns.has(summary.id),
    }));
    send(ws, {
      type: 'hello',
      sessions: summaries,
      config: publicConfig(),
      serverTime: new Date().toISOString(),
    });
  }

  function handleHttpRequest(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    if (url.pathname === '/api/health') {
      const payload = JSON.stringify({
        ok: true,
        provider: { kind: ai.kind, label: ai.label, model: ai.model },
        sessions: sessionStore.sessions.size,
        activeStreams: activeRuns.size,
        uptimeSeconds: Math.round(process.uptime()),
        time: new Date().toISOString(),
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : payload);
      return;
    }

    let relativePath;
    try {
      relativePath = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }
    if (relativePath === '/') relativePath = '/index.html';
    relativePath = relativePath.replace(/^\/+/, '');

    const publicDir = path.resolve(appConfig.publicDir);
    const filePath = path.resolve(publicDir, relativePath);
    if (filePath !== publicDir && !filePath.startsWith(publicDir + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    fs.readFile(filePath, (error, data) => {
      if (error) {
        res.writeHead(error.code === 'ENOENT' ? 404 : 500, {
          'Content-Type': 'text/plain; charset=utf-8',
        });
        res.end(error.code === 'ENOENT' ? 'Not Found' : 'Internal Server Error');
        return;
      }
      const type =
        MIME_TYPES[path.extname(filePath).toLowerCase()] ||
        'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': type,
        'Content-Length': data.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  }

  const server = http.createServer(handleHttpRequest);
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    perMessageDeflate: false,
  });
  wss.on('connection', handleConnection);
  wss.on('error', (error) => {
    log(`[ws] server error: ${error.message}`);
  });

  const heartbeat = setInterval(() => {
    for (const ws of connections) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch {
        // Ignore ping failures; the next tick will terminate it.
      }
    }
  }, appConfig.heartbeatMs);
  heartbeat.unref?.();

  async function close() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    for (const sessionId of [...idleTimers.keys()]) clearIdleTimer(sessionId);

    for (const sessionId of [...activeRuns.keys()]) {
      const session = sessionStore.get(sessionId);
      if (session) {
        interruptActiveRun(session, {
          byMessageId: null,
          reason: 'server-shutdown',
        });
      }
    }

    sessionStore.save();
    for (const ws of connections) {
      try {
        ws.terminate();
      } catch {
        // Ignore.
      }
    }

    await new Promise((resolve) => {
      try {
        wss.close(() => resolve());
      } catch {
        resolve();
      }
    });
    await new Promise((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  return {
    server,
    wss,
    store: sessionStore,
    provider: ai,
    config: appConfig,
    close,
  };
}
