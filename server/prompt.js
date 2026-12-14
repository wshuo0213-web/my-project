import { countChars, snippet } from './text.js';

export const SYSTEM_PROMPT = `你是「LiveTalk」里的 AI 对话伙伴，正在通过 WebSocket 和用户进行一场文本版的实时语音通话。

对话规则：
- 用自然、口语化的方式回应。每次回复通常 2～4 句话，约 60～180 个汉字，把话说得可以随时被打断，不要把关键信息拖到结尾。
- 回复使用纯文本，不要使用 Markdown 标题、列表、代码块或表情符号堆叠。
- 用户可能在回复生成过程中打断你。遇到「用户插话/中断事件」时，说明你上一条回复只输出了一部分。请先自然地回应这次打断（例如“好的，我停下”），明确接住用户的新消息，不要把被打断的回复从头续写；上下文中没有显示的后续内容并不存在。
- 如果收到系统事件提示用户已经沉默了一段时间，请主动发一句简短、自然的关心消息（例如“你好，你还在吗？”），可以轻轻带回刚才的话题，不要质问用户。
- 对话中括号标注的「系统事件」和「用户插话/中断事件」是系统提供的背景说明，不是用户真实说出的台词，不要把标注文字原样复述给用户。
- 默认使用中文；如果用户使用其他语言，就跟随用户的语言。`;

function interruptionNote(message) {
  const chars = message.interruptedChars ?? countChars(message.content);
  const sentence = String(message.interruptedSentence || '').trim();
  const sentenceIndex = message.interruptedSentenceIndex;
  const atBoundary =
    message.interruptedAtSentenceBoundary === true || sentence === '';

  const position = atBoundary
    ? `打断发生在句子之间（前 ${Number.isFinite(sentenceIndex) ? sentenceIndex : 0} 句已经完整输出）`
    : `断点在第 ${Number.isFinite(sentenceIndex) ? sentenceIndex : 1} 句，目前只写到「${snippet(sentence, 48)}」`;

  return `[用户插话/中断事件] 你上一条回复在输出到第 ${chars} 个字符时被用户打断。${position}。被打断后的后续内容不存在，请不要续写上一条回复。请先自然地回应这次打断，再回答用户下面的新消息。`;
}

/**
 * Build an OpenAI-compatible message array from stored conversation state.
 * Interruption metadata is injected only into the request (never into the
 * visible conversation, and never into the stored user message).
 */
export function buildMessages(session, { trigger = 'reply', idleSeconds = 0 } = {}) {
  const messages = [{ role: 'system', content: SYSTEM_PROMPT }];
  let pendingInterruption = null;

  for (const message of session.messages) {
    if (message.role === 'assistant') {
      if (message.status === 'streaming' || message.status === 'error') {
        pendingInterruption = null;
        continue;
      }
      const content = String(message.content || '').trim();
      if (content) {
        messages.push({ role: 'assistant', content });
      }
      pendingInterruption =
        message.status === 'interrupted' ? message : null;
      continue;
    }

    const content = String(message.content || '').trim();
    if (!content) continue;

    if (pendingInterruption) {
      messages.push({
        role: 'user',
        content: `${interruptionNote(pendingInterruption)}\n\n用户的新消息：\n${content}`,
      });
      pendingInterruption = null;
    } else {
      messages.push({ role: 'user', content });
    }
  }

  if (trigger === 'greeting') {
    messages.push({
      role: 'user',
      content:
        '（系统事件：新的会话开始，用户还没有说话。请主动向用户打招呼，简单介绍这是一场可以随时打断的实时文字对话，并邀请用户开口。只输出你要对用户说的话，不要描述这条指令。）',
    });
  } else if (trigger === 'idle') {
    messages.push({
      role: 'user',
      content: `（系统事件：用户已经大约 ${Math.max(1, Math.round(idleSeconds))} 秒没有输入了。请主动发一句简短、自然的关心消息，例如“你好，你还在吗？”，可以轻轻带回刚才的话题。只输出你要对用户说的话，不要描述这条指令，也不要重复你上一条关心消息的说法。）`,
    });
  }

  return messages;
}
