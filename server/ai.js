import { snippet } from './text.js';

function labelForBaseUrl(baseUrl) {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host.includes('openai')) return 'OpenAI';
    if (host.includes('deepseek')) return 'DeepSeek';
    if (host.includes('generativelanguage')) return 'Google Gemini';
    if (host.includes('openrouter')) return 'OpenRouter';
    return 'OpenAI 兼容 API';
  } catch {
    return 'OpenAI 兼容 API';
  }
}

function splitIntoChunks(text) {
  const chars = Array.from(text);
  const pattern = [4, 7, 3, 9, 5, 6];
  const chunks = [];
  let index = 0;
  let step = 0;
  while (index < chars.length) {
    const size = pattern[step % pattern.length];
    chunks.push(chars.slice(index, index + size).join(''));
    index += size;
    step += 1;
  }
  return chunks;
}

function mockReply({ trigger, meta = {} }) {
  const userText = snippet(meta.userText || '这件事', 34);

  if (trigger === 'greeting') {
    return (
      '你好，我是你的实时 AI 对话伙伴。现在开始，我们可以像打电话一样聊天：我会慢慢地把回复说给你听，你可以随时发来新消息打断我。' +
      '无论是想法、问题，还是随口的一句话，都可以直接说。你今天想先聊点什么？'
    );
  }

  if (trigger === 'idle') {
    return (
      '你好，你还在吗？我刚刚还在这里等你。如果你还在，随时告诉我你想继续什么；' +
      '如果暂时离开了，也没关系，我会在这里等你回来。'
    );
  }

  const interruption = meta.interruption;
  if (interruption) {
    const chars = interruption.interruptedChars ?? 0;
    const index = interruption.interruptedSentenceIndex;
    const sentence = interruption.interruptedSentence || '';
    const where = sentence
      ? `第 ${Number.isFinite(index) ? index : 1} 句附近（「${snippet(sentence, 34)}」）`
      : '句子之间';
    return (
      `好的，我先停下来。刚才我正说到${where}，已经输出了 ${chars} 个字符时被你打断了。` +
      `你刚才说「${userText}」，我听到了。我们先把原来没说完的部分放下，按你现在的方向继续。` +
      '我先回应你最关心的这一点；如果你觉得还不够具体，我们可以马上再往下拆。你想让我先说结论，还是先说理由？'
    );
  }

  const prefix = meta.afterIdle ? '你回来啦，我们继续刚才的话题。' : '';
  const variants = [
    `${prefix}我听到了。你刚才提到「${userText}」，这个问题可以从两个层面来看：` +
      '先看眼前最直接的影响，再看它会不会改变你接下来的选择。按我们现在这种实时对话的节奏，' +
      '我更想先确认你最在意的是哪一点，然后我们再把那一部分说透。你也可以随时打断我，把话题拉到你更关心的方向。你更想先聊实际怎么做，还是先聊为什么？',
    `${prefix}这是个好问题。我的第一反应是：不要急着把所有事情一次解决，` +
      `先把「${userText}」拆成一个现在就能验证的小步骤。这样即使我们聊到一半你有了新的想法，也可以马上调整方向。` +
      '如果中途你发现方向不对，直接告诉我，我不会硬按原计划往下说。你觉得这个切入点合适吗？',
    `${prefix}我在听。关于「${userText}」，我会先把我的判断放在前面：这件事值得做，但需要控制范围，` +
      '先做出一个能运行、能看到反馈的版本。之后我们再根据反馈决定要不要继续扩展。' +
      '保持节奏比一次说完更重要，这样你随时可以改变方向。你同意先从最小的可验证步骤开始吗？',
  ];
  const turn = Number.isFinite(meta.turn) ? meta.turn : 0;
  return variants[Math.abs(turn) % variants.length];
}

function createMockProvider() {
  return {
    kind: 'mock',
    label: '演示模式 (Mock)',
    model: 'live-talk-demo',
    async *stream(_messages, options = {}) {
      const text = mockReply({
        trigger: options.trigger || 'reply',
        meta: options.meta || {},
      });
      for (const chunk of splitIntoChunks(text)) {
        yield chunk;
      }
    },
  };
}

function createOpenAICompatibleProvider(config) {
  return {
    kind: 'openai',
    label: config.aiLabel || labelForBaseUrl(config.aiBaseUrl),
    model: config.aiModel,

    async *stream(messages, { signal } = {}) {
      const endpoint = `${config.aiBaseUrl}${config.aiChatPath}`;
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.aiApiKey}`,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({
          model: config.aiModel,
          messages,
          stream: true,
          temperature: config.aiTemperature,
          max_tokens: config.aiMaxTokens,
        }),
        signal,
      });

      if (!response.ok) {
        let detail = '';
        try {
          detail = (await response.text()).slice(0, 500);
        } catch {
          // Keep the HTTP status as the only diagnostic.
        }
        throw new Error(
          `AI provider returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
        );
      }
      if (!response.body) {
        throw new Error('AI provider returned an empty response body');
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      const parseLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) return { done: false, delta: '' };
        const data = trimmed.slice(5).trim();
        if (!data) return { done: false, delta: '' };
        if (data === '[DONE]') return { done: true, delta: '' };

        let event;
        try {
          event = JSON.parse(data);
        } catch {
          return { done: false, delta: '' };
        }
        if (event.error) {
          throw new Error(
            event.error.message || 'AI provider reported a stream error',
          );
        }
        const delta = event.choices?.[0]?.delta?.content;
        return {
          done: false,
          delta: typeof delta === 'string' ? delta : '',
        };
      };

      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let newlineIndex;
          while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, newlineIndex);
            buffer = buffer.slice(newlineIndex + 1);
            const parsed = parseLine(line);
            if (parsed.done) return;
            if (parsed.delta) yield parsed.delta;
          }
        }

        buffer += decoder.decode();
        if (buffer.trim()) {
          const parsed = parseLine(buffer);
          if (!parsed.done && parsed.delta) yield parsed.delta;
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // Reader is already closed.
        }
      }
    },
  };
}

export function createProvider(config) {
  const requested = config.aiProvider || 'auto';

  if (requested === 'mock' || (requested === 'auto' && !config.aiApiKey)) {
    return createMockProvider();
  }
  if (requested === 'openai' && !config.aiApiKey) {
    throw new Error(
      'AI_PROVIDER=openai requires AI_API_KEY. Set it in .env or switch AI_PROVIDER=mock.',
    );
  }
  return createOpenAICompatibleProvider(config);
}
