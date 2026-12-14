import fs from 'node:fs';
import path from 'node:path';

import { analyzeInterruption, newId } from './text.js';

const STORE_VERSION = 1;

function normalizeAssistant(message, now) {
  const content = typeof message.content === 'string' ? message.content : '';
  message.content = content;
  message.status = message.status || 'complete';
  message.trigger = message.trigger || 'reply';
  message.finishedAt = message.finishedAt || null;
  message.error = message.error || null;
  message.interruptedBy = message.interruptedBy || null;
  message.interruptedReason = message.interruptedReason || null;

  if (message.status === 'streaming') {
    const info = analyzeInterruption(content);
    Object.assign(message, info, {
      status: 'interrupted',
      interruptedReason: 'server-restart',
      interruptedBy: null,
      finishedAt: message.finishedAt || now,
      error: null,
    });
    return true;
  }
  return false;
}

function normalizeMessage(message, now) {
  const normalized = {
    ...message,
    id: message.id || newId('m'),
    role: message.role === 'assistant' ? 'assistant' : 'user',
    content: typeof message.content === 'string' ? message.content : '',
    createdAt: message.createdAt || now,
    status: message.status || 'complete',
  };
  if (normalized.role === 'assistant') {
    if (normalizeAssistant(normalized, now)) {
      normalized.recovered = true;
    }
  } else {
    normalized.status = 'complete';
  }
  return normalized;
}

export class SessionStore {
  constructor(dataDir, { logger = console } = {}) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'store.json');
    this.logger = logger;
    this.sessions = new Map();
    this.loaded = false;
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.load();
  }

  load() {
    if (!fs.existsSync(this.file)) {
      this.loaded = true;
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (error) {
      const backup = `${this.file}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.file, backup);
      } catch {
        // Ignore a failed backup; start with an empty store either way.
      }
      this.logger.error(
        `[store] Could not parse ${this.file}; moved it to ${backup}: ${error.message}`,
      );
      this.loaded = true;
      return;
    }

    const now = new Date().toISOString();
    let recovered = false;
    const sessions = Array.isArray(parsed?.sessions) ? parsed.sessions : [];
    for (const raw of sessions) {
      if (!raw || typeof raw !== 'object') continue;
      const session = {
        id: raw.id || newId('s'),
        title: typeof raw.title === 'string' ? raw.title : '新对话',
        createdAt: raw.createdAt || now,
        updatedAt: raw.updatedAt || raw.createdAt || now,
        idleNudges: Number.isFinite(raw.idleNudges) ? raw.idleNudges : 0,
        messages: [],
      };
      if (Array.isArray(raw.messages)) {
        for (const rawMessage of raw.messages) {
          if (!rawMessage || typeof rawMessage !== 'object') continue;
          const normalized = normalizeMessage(rawMessage, now);
          if (normalized.recovered) {
            recovered = true;
            delete normalized.recovered;
          }
          session.messages.push(normalized);
        }
      }
      this.sessions.set(session.id, session);
    }
    this.loaded = true;

    if (recovered) {
      this.save();
    }
  }

  save() {
    try {
      const payload = JSON.stringify(
        {
          version: STORE_VERSION,
          savedAt: new Date().toISOString(),
          sessions: [...this.sessions.values()],
        },
        null,
        2,
      );
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (error) {
      this.logger.error(`[store] Failed to save ${this.file}: ${error.message}`);
    }
  }

  createSession() {
    const now = new Date().toISOString();
    const session = {
      id: newId('s'),
      title: '新对话',
      createdAt: now,
      updatedAt: now,
      idleNudges: 0,
      messages: [],
    };
    this.sessions.set(session.id, session);
    this.save();
    return session;
  }

  get(id) {
    return this.sessions.get(id) || null;
  }

  remove(id) {
    const existed = this.sessions.delete(id);
    if (existed) this.save();
    return existed;
  }

  list() {
    return [...this.sessions.values()];
  }

  listSummaries() {
    return this.list()
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .map((session) => {
        const last = session.messages[session.messages.length - 1] || null;
        return {
          id: session.id,
          title: session.title,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          messageCount: session.messages.length,
          lastMessageAt: last?.createdAt || null,
          lastMessagePreview: last
            ? {
                role: last.role,
                content: String(last.content || '').slice(0, 120),
                status: last.status || 'complete',
              }
            : null,
        };
      });
  }
}
