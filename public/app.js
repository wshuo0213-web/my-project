const ACTIVE_KEY = 'livetalk.activeSession';
const THEME_KEY = 'livetalk.theme';

const els = {
  connectionPill: document.getElementById('connection-pill'),
  connectionText: document.getElementById('connection-text'),
  themeToggle: document.getElementById('theme-toggle'),
  providerChip: document.getElementById('provider-chip'),
  providerLabel: document.getElementById('provider-label'),
  streamRate: document.getElementById('stream-rate'),
  idleSeconds: document.getElementById('idle-seconds'),
  tabs: document.getElementById('tabs'),
  newChatBtn: document.getElementById('new-chat-btn'),
  messages: document.getElementById('messages'),
  disconnectBanner: document.getElementById('disconnect-banner'),
  disconnectText: document.getElementById('disconnect-text'),
  scrollBottom: document.getElementById('scroll-bottom'),
  typingBar: document.getElementById('typing-bar'),
  typingText: document.getElementById('typing-text'),
  composer: document.getElementById('composer'),
  messageInput: document.getElementById('message-input'),
  sendBtn: document.getElementById('send-btn'),
  sendLabel: document.getElementById('send-label'),
  toastContainer: document.getElementById('toast-container'),
};

const state = {
  ws: null,
  connected: false,
  connectionState: 'connecting',
  synced: false,
  syncing: false,
  reconnectAttempt: 0,
  reconnectTimer: null,
  serverConfig: null,
  sessions: new Map(),
  order: [],
  activeId: null,
  unread: new Set(),
  pendingCreate: false,
  createTimer: null,
  composing: false,
  theme: document.documentElement.dataset.theme || 'dark',
  messageNodes: new Map(),
};

/* -------------------------------------------------------------------------- */
/* Small DOM / format helpers                                                 */
/* -------------------------------------------------------------------------- */

function el(tag, className = '', text = undefined) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function formatTimestamp(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) return time;
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${time}`;
}

function formatFullTimestamp(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

function readStoredActive() {
  try {
    return localStorage.getItem(ACTIVE_KEY);
  } catch {
    return null;
  }
}

function storeActive(id) {
  try {
    if (id) localStorage.setItem(ACTIVE_KEY, id);
    else localStorage.removeItem(ACTIVE_KEY);
  } catch {
    // localStorage may be unavailable; active tab still works in memory.
  }
}

function getActiveSession() {
  return state.activeId ? state.sessions.get(state.activeId) || null : null;
}

function findMessage(session, id) {
  return session.messages.find((message) => message.id === id) || null;
}

function upsertMessage(session, incoming) {
  const index = session.messages.findIndex((message) => message.id === incoming.id);
  if (index === -1) {
    session.messages.push(incoming);
    return { message: incoming, existed: false };
  }
  session.messages[index] = incoming;
  return { message: incoming, existed: true };
}

function showToast(text, type = 'info') {
  if (!text) return;
  const toast = el('div', `toast toast--${type}`, text);
  els.toastContainer.append(toast);
  window.setTimeout(() => {
    toast.classList.add('is-leaving');
    window.setTimeout(() => toast.remove(), 260);
  }, 3600);
}

/* -------------------------------------------------------------------------- */
/* Theme + server config                                                      */
/* -------------------------------------------------------------------------- */

function applyTheme(theme) {
  state.theme = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = state.theme;
  try {
    localStorage.setItem(THEME_KEY, state.theme);
  } catch {
    // ignore
  }
  const nextLabel = state.theme === 'dark' ? '浅色' : '深色';
  els.themeToggle.setAttribute('aria-label', `切换到${nextLabel}模式`);
  els.themeToggle.title = `切换到${nextLabel}模式`;
}

function applyServerConfig(config) {
  state.serverConfig = config || {};
  const provider = config?.provider || {};
  els.providerLabel.textContent = `${provider.label || 'AI'} · ${provider.model || ''}`.trim();
  els.providerChip.classList.toggle('is-mock', provider.kind === 'mock');
  els.providerChip.title =
    provider.kind === 'mock'
      ? '当前未配置真实大模型，正在使用内置 Mock 流式演示'
      : '当前使用真实大模型流式接口';
  els.streamRate.textContent = String(config?.streamCharsPerSec ?? '--');
  els.idleSeconds.textContent = String(
    Math.round((config?.idleTimeoutMs ?? 0) / 1000),
  );
  if (config?.maxUserChars) {
    els.messageInput.maxLength = config.maxUserChars;
  }
}

/* -------------------------------------------------------------------------- */
/* Connection status                                                          */
/* -------------------------------------------------------------------------- */

function setConnectionStatus(status) {
  state.connectionState = status;
  els.connectionPill.className = `status-pill status-${status}`;
  const labels = {
    connecting: '连接中…',
    connected: '已连接',
    reconnecting: '重连中…',
    disconnected: '已断开',
  };
  els.connectionText.textContent = labels[status] || status;
  els.disconnectBanner.hidden = !(
    status === 'reconnecting' || status === 'disconnected'
  );
  els.disconnectText.textContent =
    status === 'disconnected' ? '连接已断开' : '连接已断开，正在重连…';
  updateControls();
}

function scheduleReconnect() {
  window.clearTimeout(state.reconnectTimer);
  const delay = Math.min(8000, 500 * 2 ** Math.min(state.reconnectAttempt, 4));
  state.reconnectAttempt += 1;
  setConnectionStatus('reconnecting');
  state.reconnectTimer = window.setTimeout(connect, delay);
}

function connect() {
  if (state.connected || state.ws) return;

  setConnectionStatus(state.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${protocol}//${window.location.host}/ws`);
  state.ws = ws;

  ws.addEventListener('open', () => {
    if (state.ws !== ws) return;
    state.connected = true;
    state.reconnectAttempt = 0;
    setConnectionStatus('connected');
  });

  ws.addEventListener('message', (event) => {
    if (state.ws !== ws) return;
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    try {
      handleServerMessage(message);
    } catch (error) {
      console.error('[livetalk] failed to handle server message', error);
    }
  });

  ws.addEventListener('close', () => {
    if (state.ws !== ws) return;
    state.ws = null;
    state.connected = false;
    state.synced = false;
    state.syncing = false;
    state.pendingCreate = false;
    window.clearTimeout(state.createTimer);
    for (const session of state.sessions.values()) {
      session.generating = false;
    }
    renderTabs();
    renderActiveMessages();
    scheduleReconnect();
  });

  ws.addEventListener('error', () => {
    // Close will follow and trigger the reconnect path.
  });
}

function sendJson(payload) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    showToast('连接已断开，请稍候…', 'error');
    return false;
  }
  state.ws.send(JSON.stringify(payload));
  return true;
}

/* -------------------------------------------------------------------------- */
/* Tabs                                                                       */
/* -------------------------------------------------------------------------- */

function renderTabs() {
  const fragment = document.createDocumentFragment();
  for (const id of state.order) {
    const session = state.sessions.get(id);
    if (!session) continue;

    const tab = el('div', 'tab');
    tab.dataset.sessionId = id;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(id === state.activeId));
    tab.tabIndex = 0;
    tab.title = session.title || '新对话';
    if (id === state.activeId) tab.classList.add('is-active');
    if (session.generating) tab.classList.add('is-generating');
    if (state.unread.has(id)) tab.classList.add('has-unread');

    const status = el('span', 'tab-status');
    status.setAttribute('aria-hidden', 'true');
    const title = el('span', 'tab-title', session.title || '新对话');
    const close = el('button', 'tab-close', '×');
    close.type = 'button';
    close.title = '关闭并删除这个会话';
    close.setAttribute(
      'aria-label',
      `关闭并删除会话：${session.title || '新对话'}`,
    );
    tab.append(status, title, close);
    fragment.append(tab);
  }
  els.tabs.replaceChildren(fragment);

  const activeTab = els.tabs.querySelector('.tab.is-active');
  if (activeTab) {
    window.requestAnimationFrame(() => {
      activeTab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
  }
  updateControls();
}

function updateNewChatButton() {
  els.newChatBtn.disabled =
    !state.connected || state.pendingCreate || !state.synced;
  const label = els.newChatBtn.querySelector('span');
  if (label) label.textContent = state.pendingCreate ? '创建中…' : '新对话';
}

/* -------------------------------------------------------------------------- */
/* Messages rendering                                                         */
/* -------------------------------------------------------------------------- */

function buildInterruptionNote(message) {
  const chars =
    message.interruptedChars ??
    Array.from(String(message.content || '')).length;
  const note = el('div', 'interruption-note');
  const strong = el(
    'strong',
    '',
    message.interruptedReason === 'server-restart' ||
      message.interruptedReason === 'server-shutdown'
      ? '连接中断'
      : '已打断',
  );
  note.append(
    strong,
    document.createTextNode(` · 已输出 ${chars} 个字符`),
  );

  if (message.interruptedAtSentenceBoundary) {
    note.append(
      el(
        'span',
        '',
        ` · 位于句间（前 ${message.interruptedSentenceIndex ?? 0} 句完整）`,
      ),
    );
  } else {
    note.append(
      el(
        'span',
        '',
        ` · 断点在第 ${message.interruptedSentenceIndex ?? 1} 句`,
      ),
    );
  }

  if (message.interruptedSentence) {
    const fragment = el(
      'span',
      'interruption-fragment',
      `断点句：“${message.interruptedSentence}”`,
    );
    fragment.title = message.interruptedSentence;
    note.append(fragment);
  }
  return note;
}

function buildMessageNode(message, { animate = false } = {}) {
  const isUser = message.role === 'user';
  const article = el(
    'article',
    `message message--${isUser ? 'user' : 'assistant'}${animate ? '' : ' no-animation'}`,
  );
  article.dataset.messageId = message.id;
  article.dataset.status = message.status || 'complete';
  article.dataset.trigger = message.trigger || 'reply';

  const avatar = el('div', 'avatar', isUser ? '我' : 'AI');
  avatar.setAttribute('aria-hidden', 'true');

  const main = el('div', 'message-main');
  const header = el('header', 'message-header');
  const speaker = el('span', 'speaker', isUser ? '你' : 'LiveTalk AI');
  header.append(speaker);

  if (!isUser) {
    if (message.trigger === 'greeting') {
      header.append(el('span', 'badge badge--greeting', '主动发起'));
    } else if (message.trigger === 'idle') {
      header.append(el('span', 'badge badge--idle', '主动跟进'));
    }

    if (message.status === 'streaming') {
      header.append(el('span', 'badge badge--streaming', '输入中'));
    } else if (message.status === 'interrupted') {
      header.append(el('span', 'badge badge--interrupted', '已打断'));
    } else if (message.status === 'error') {
      header.append(el('span', 'badge badge--error', '生成失败'));
    }
  }

  const time = el('time', 'message-time', formatTimestamp(message.createdAt));
  if (message.createdAt) time.dateTime = message.createdAt;
  time.title = formatFullTimestamp(message.createdAt);
  header.append(time);

  const bubble = el('div', 'bubble');
  const content = el('div', 'message-content');
  content.textContent = message.content || '';
  bubble.append(content);

  if (message.status === 'interrupted') {
    bubble.append(buildInterruptionNote(message));
  }
  if (message.status === 'error') {
    bubble.append(
      el(
        'div',
        'error-note',
        message.error || '这次回复生成失败，请稍后重试。',
      ),
    );
  }

  main.append(header, bubble);
  article.append(avatar, main);
  return article;
}

function removeEmptyState() {
  const empty = els.messages.querySelector('.messages-empty');
  if (empty) empty.remove();
}

function renderEmptyState() {
  const empty = el('div', 'messages-empty');
  const strong = el('strong');
  let title = '正在连接服务器…';
  let hint = 'WebSocket 建立后，AI 会主动开始对话。';

  if (!state.connected) {
    title =
      state.connectionState === 'reconnecting'
        ? '连接中断，正在重连…'
        : '正在连接服务器…';
    hint = '恢复连接后会自动同步会话历史。';
  } else if (!state.synced) {
    title = '正在同步会话历史…';
    hint = '稍等一下，正在从服务端恢复你的对话。';
  } else if (!state.activeId) {
    title = '正在准备新对话…';
    hint = 'AI 会主动向你发出第一条消息。';
  } else {
    title = '新对话即将开始';
    hint = 'AI 正在准备主动开场白…';
  }

  strong.textContent = title;
  empty.append(strong, document.createTextNode(hint));
  els.messages.replaceChildren(empty);
}

function isNearBottom() {
  return (
    els.messages.scrollHeight -
      els.messages.scrollTop -
      els.messages.clientHeight <
    96
  );
}

function scrollToLatest(behavior = 'auto') {
  els.messages.scrollTo({
    top: els.messages.scrollHeight,
    behavior,
  });
  updateScrollButton();
}

function updateScrollButton() {
  const session = getActiveSession();
  const hasMessages = Boolean(session && session.messages.length > 0);
  els.scrollBottom.hidden = !hasMessages || isNearBottom();
}

function renderActiveMessages({ animate = false } = {}) {
  const session = getActiveSession();
  state.messageNodes.clear();

  if (!session) {
    renderEmptyState();
    updateScrollButton();
    return;
  }

  if (session.messages.length === 0) {
    renderEmptyState();
    updateScrollButton();
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const message of session.messages) {
    const node = buildMessageNode(message, { animate });
    state.messageNodes.set(message.id, node);
    fragment.append(node);
  }
  els.messages.replaceChildren(fragment);
  scrollToLatest();
}

function replaceMessageNode(message, { animate = false } = {}) {
  const old = state.messageNodes.get(message.id);
  const node = buildMessageNode(message, { animate });
  if (old) {
    old.replaceWith(node);
  } else {
    removeEmptyState();
    els.messages.append(node);
  }
  state.messageNodes.set(message.id, node);
}

function appendMessageNode(message, { animate = true } = {}) {
  removeEmptyState();
  const old = state.messageNodes.get(message.id);
  if (old) return old;
  const node = buildMessageNode(message, { animate });
  state.messageNodes.set(message.id, node);
  els.messages.append(node);
  return node;
}

function updateMessageContent(message) {
  const node = state.messageNodes.get(message.id);
  if (!node) return false;
  const content = node.querySelector('.message-content');
  if (content) content.textContent = message.content || '';
  return true;
}

/* -------------------------------------------------------------------------- */
/* Composer                                                                   */
/* -------------------------------------------------------------------------- */

function updateControls() {
  const active = getActiveSession();
  const generating = Boolean(active?.generating);
  const hasText = els.messageInput.value.trim().length > 0;
  const canSend = state.connected && state.synced && Boolean(active);

  els.sendBtn.disabled = !canSend || !hasText;
  els.sendBtn.classList.toggle('is-interrupt', generating);
  els.sendLabel.textContent = generating ? '插话' : '发送';
  els.sendBtn.title = generating
    ? '发送这条消息并打断当前 AI 回复'
    : '发送消息';

  els.typingBar.hidden = !generating;
  els.typingText.textContent = 'AI 正在输入…';

  els.disconnectBanner.hidden = !(
    state.connectionState === 'reconnecting' ||
    state.connectionState === 'disconnected'
  );

  els.messages.setAttribute('aria-busy', String(generating));
  updateNewChatButton();
}

function autoGrowInput() {
  const input = els.messageInput;
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
}

function submitMessage() {
  const text = els.messageInput.value.trim();
  if (!text) return;

  if (!state.connected || !state.synced) {
    showToast('连接尚未准备好，请稍候再发送。', 'error');
    return;
  }
  if (!state.activeId) {
    showToast('当前没有可用的会话。', 'error');
    return;
  }

  const sent = sendJson({
    type: 'message:send',
    sessionId: state.activeId,
    text,
  });
  if (!sent) return;

  els.messageInput.value = '';
  autoGrowInput();
  updateControls();
  els.messageInput.focus();
}

/* -------------------------------------------------------------------------- */
/* Session actions                                                           */
/* -------------------------------------------------------------------------- */

function createSession() {
  if (!state.connected || state.pendingCreate || !state.synced) return;
  state.pendingCreate = true;
  window.clearTimeout(state.createTimer);
  updateControls();
  sendJson({ type: 'session:create' });

  state.createTimer = window.setTimeout(() => {
    if (!state.pendingCreate) return;
    state.pendingCreate = false;
    updateControls();
    showToast('创建会话超时，请重试。', 'error');
  }, 6000);
}

function selectSession(id) {
  const session = state.sessions.get(id);
  if (!session) return;
  if (state.activeId !== id) {
    state.activeId = id;
    storeActive(id);
    state.unread.delete(id);
    if (state.connected) {
      sendJson({ type: 'session:select', sessionId: id });
    }
  } else {
    state.unread.delete(id);
  }
  renderTabs();
  renderActiveMessages();
  updateControls();
  els.messageInput.focus();
}

function closeSession(id) {
  const session = state.sessions.get(id);
  if (!session) return;
  if (!state.connected) {
    showToast('网络断开时无法删除会话。', 'error');
    return;
  }
  const title = session.title || '新对话';
  if (
    !window.confirm(
      `关闭并删除「${title}」？\n\n这个会话的历史记录也会被删除，无法恢复。`,
    )
  ) {
    return;
  }
  sendJson({ type: 'session:delete', sessionId: id });
}

/* -------------------------------------------------------------------------- */
/* Server events                                                              */
/* -------------------------------------------------------------------------- */

function handleHello(message) {
  applyServerConfig(message.config);
  window.clearTimeout(state.createTimer);
  state.pendingCreate = false;
  state.reconnectAttempt = 0;

  const preferred =
    state.activeId || readStoredActive() || null;
  const previousSessions = state.sessions;
  const nextSessions = new Map();
  const previousUnread = state.unread;
  const nextUnread = new Set();

  for (const summary of message.sessions || []) {
    const old = previousSessions.get(summary.id);
    if (old && previousUnread.has(summary.id)) nextUnread.add(summary.id);
    nextSessions.set(summary.id, {
      ...(old || {}),
      id: summary.id,
      title: summary.title || '新对话',
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
      messages: Array.isArray(old?.messages) ? old.messages : [],
      generating: Boolean(summary.generating),
    });
  }

  state.sessions = nextSessions;
  state.order = [...nextSessions.keys()];
  state.syncing = false;
  state.synced = false;
  state.unread = nextUnread;

  let activeId = preferred && nextSessions.has(preferred) ? preferred : null;
  if (!activeId && state.order.length > 0) {
    let latest = null;
    for (const summary of message.sessions || []) {
      if (
        !latest ||
        String(summary.updatedAt || '').localeCompare(String(latest.updatedAt || '')) >
          0
      ) {
        latest = summary;
      }
    }
    activeId = latest?.id || state.order[state.order.length - 1];
  }
  state.activeId = activeId;
  if (activeId) {
    state.unread.delete(activeId);
    storeActive(activeId);
  }

  renderTabs();
  renderActiveMessages();
  updateControls();

  if (state.order.length === 0) {
    state.synced = true;
    updateControls();
    createSession();
    return;
  }

  state.syncing = true;
  state.synced = false;
  updateControls();
  sendJson({
    type: 'client:sync',
    sessionIds: state.order,
    activeSessionId: state.activeId,
  });
}

function handleSyncDone() {
  state.syncing = false;
  state.synced = true;
  renderTabs();
  renderActiveMessages();
  updateControls();
}

function handleSessionSnapshot(message) {
  const incoming = message.session;
  if (!incoming || typeof incoming.id !== 'string') return;
  const existing = state.sessions.get(incoming.id);
  const messages = Array.isArray(incoming.messages) ? incoming.messages : [];
  const session = {
    ...(existing || {}),
    ...incoming,
    messages,
    generating:
      Boolean(message.generating) ||
      messages.some((entry) => entry.status === 'streaming'),
  };
  state.sessions.set(session.id, session);
  if (!state.order.includes(session.id)) {
    state.order.push(session.id);
  }
  if (state.synced && session.id === state.activeId) {
    renderTabs();
    renderActiveMessages();
    updateControls();
  }
}

function handleSessionCreated(message) {
  const incoming = message.session;
  if (!incoming || typeof incoming.id !== 'string') return;
  state.pendingCreate = false;
  window.clearTimeout(state.createTimer);
  const session = {
    ...incoming,
    messages: Array.isArray(incoming.messages) ? incoming.messages : [],
    generating: false,
  };
  state.sessions.set(session.id, session);
  if (!state.order.includes(session.id)) state.order.push(session.id);
  state.synced = true;
  state.syncing = false;
  state.activeId = session.id;
  state.unread.delete(session.id);
  storeActive(session.id);
  renderTabs();
  renderActiveMessages();
  updateControls();
  els.messageInput.focus();
}

function handleSessionDeleted(sessionId) {
  const index = state.order.indexOf(sessionId);
  const wasActive = state.activeId === sessionId;
  state.order = state.order.filter((id) => id !== sessionId);
  state.sessions.delete(sessionId);
  state.unread.delete(sessionId);

  if (wasActive) {
    state.activeId = null;
    if (state.order.length > 0) {
      const nextId = state.order[Math.min(index, state.order.length - 1)];
      state.activeId = nextId;
      state.unread.delete(nextId);
      storeActive(nextId);
      if (state.connected) {
        sendJson({ type: 'session:select', sessionId: nextId });
      }
    } else {
      storeActive(null);
      if (state.connected && state.synced) createSession();
    }
  }

  renderTabs();
  renderActiveMessages();
  updateControls();
}

function handleSessionUpdated(message) {
  const session = message.sessionId ? state.sessions.get(message.sessionId) : null;
  if (!session || !message.session) return;
  session.title = message.session.title || session.title;
  if (message.session.updatedAt) session.updatedAt = message.session.updatedAt;
  if (typeof message.session.generating === 'boolean') {
    session.generating = message.session.generating;
  }
  renderTabs();
  updateControls();
}

function handleUserMessage(message) {
  const session = state.sessions.get(message.sessionId);
  if (!session) return;
  if (message.title) session.title = message.title;

  const existed = Boolean(findMessage(session, message.message.id));
  if (!existed) {
    session.messages.push(message.message);
    session.updatedAt = message.message.createdAt || session.updatedAt;
  }
  if (message.sessionId !== state.activeId) {
    renderTabs();
    updateControls();
    return;
  }

  renderTabs();
  appendMessageNode(message.message, { animate: !existed });
  if (existed) replaceMessageNode(message.message);
  scrollToLatest();
  updateControls();
}

function handleAssistantStart(message) {
  const session = state.sessions.get(message.sessionId);
  if (!session) return;
  const existing = findMessage(session, message.message.id);
  if (existing) {
    Object.assign(existing, message.message);
  } else {
    session.messages.push(message.message);
  }
  session.generating = true;
  session.updatedAt = message.message.createdAt || session.updatedAt;

  renderTabs();
  if (session.id === state.activeId) {
    const nearBottom = isNearBottom();
    if (existing) {
      replaceMessageNode(message.message, { animate: false });
    } else {
      appendMessageNode(message.message);
    }
    if (nearBottom) scrollToLatest();
    updateScrollButton();
  }
  updateControls();
}

function handleAssistantDelta(message) {
  const session = state.sessions.get(message.sessionId);
  if (!session) return;
  const assistant = findMessage(session, message.messageId);
  if (!assistant) return;
  assistant.content += message.delta;
  session.generating = true;

  if (session.id === state.activeId) {
    const nearBottom = isNearBottom();
    if (!updateMessageContent(assistant)) {
      renderActiveMessages();
      if (nearBottom) scrollToLatest();
    } else if (nearBottom) {
      scrollToLatest();
    } else {
      updateScrollButton();
    }
  }
}

function handleAssistantFinal(message) {
  const session = state.sessions.get(message.sessionId);
  if (!session) return;
  const existing = findMessage(session, message.messageId);
  if (existing) {
    Object.assign(existing, message.message);
  } else {
    session.messages.push(message.message);
  }
  session.generating = false;
  session.updatedAt = message.message.finishedAt || session.updatedAt;

  if (session.id === state.activeId) {
    const nearBottom = isNearBottom();
    replaceMessageNode(message.message, { animate: false });
    if (nearBottom) scrollToLatest();
    updateScrollButton();
  } else {
    state.unread.add(session.id);
  }

  if (message.type === 'assistant:error') {
    showToast('AI 回复生成失败，请检查模型配置或稍后重试。', 'error');
  }

  renderTabs();
  updateControls();
}

function handleServerMessage(message) {
  switch (message.type) {
    case 'hello':
      handleHello(message);
      break;
    case 'session:snapshot':
      handleSessionSnapshot(message);
      break;
    case 'sync:done':
      handleSyncDone();
      break;
    case 'session:created':
      handleSessionCreated(message);
      break;
    case 'session:deleted':
      handleSessionDeleted(message.sessionId);
      break;
    case 'session:updated':
      handleSessionUpdated(message);
      break;
    case 'user:message':
      handleUserMessage(message);
      break;
    case 'assistant:start':
      handleAssistantStart(message);
      break;
    case 'assistant:delta':
      handleAssistantDelta(message);
      break;
    case 'assistant:done':
    case 'assistant:interrupted':
    case 'assistant:error':
      handleAssistantFinal(message);
      break;
    case 'error':
      showToast(message.message || '服务端返回了错误。', 'error');
      break;
    case 'pong':
      break;
    default:
      break;
  }
}

/* -------------------------------------------------------------------------- */
/* Events + init                                                              */
/* -------------------------------------------------------------------------- */

els.composer.addEventListener('submit', (event) => {
  event.preventDefault();
  submitMessage();
});

els.messageInput.addEventListener('input', () => {
  autoGrowInput();
  updateControls();
});

els.messageInput.addEventListener('keydown', (event) => {
  if (
    event.key === 'Enter' &&
    !event.shiftKey &&
    !event.isComposing &&
    !state.composing
  ) {
    event.preventDefault();
    submitMessage();
  }
});

els.messageInput.addEventListener('compositionstart', () => {
  state.composing = true;
});
els.messageInput.addEventListener('compositionend', () => {
  state.composing = false;
});

els.messages.addEventListener('scroll', () => {
  updateScrollButton();
});

els.scrollBottom.addEventListener('click', () => {
  scrollToLatest('smooth');
});

els.newChatBtn.addEventListener('click', createSession);

els.tabs.addEventListener('click', (event) => {
  const closeButton = event.target.closest('.tab-close');
  const tab = event.target.closest('.tab');
  if (!tab) return;
  if (closeButton) {
    event.stopPropagation();
    closeSession(tab.dataset.sessionId);
    return;
  }
  selectSession(tab.dataset.sessionId);
});

els.tabs.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const tab = event.target.closest('.tab');
  if (!tab || event.target !== tab) return;
  event.preventDefault();
  selectSession(tab.dataset.sessionId);
});

els.themeToggle.addEventListener('click', () => {
  applyTheme(state.theme === 'dark' ? 'light' : 'dark');
});

function init() {
  applyTheme(state.theme);
  applyServerConfig(null);
  setConnectionStatus('connecting');
  renderTabs();
  renderActiveMessages();
  updateControls();
  connect();
}

init();
