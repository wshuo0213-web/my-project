# LiveTalk

> 基于 WebSocket 的实时流式 AI 聊天应用  
> 2026 实验室技术考核 · 第四方向「AI 应用软件」· **A1 实时流式 AI 聊天系统**  
> GitHub 仓库：<https://github.com/wshuo0213-web/my-project>

LiveTalk 把聊天做成一场「文本版 AI 电话」：会话由 AI 主动开场，回复慢速流式出现；用户可以在 AI 说话途中直接发送新消息打断它。服务端会保存已经输出的半句话、**具体断点位置和断点所在的句子**，再把这份中断信息带入下一轮上下文。AI 会在新回复里先回应打断，再回答用户的新消息。用户沉默一段时间后，AI 还会主动问候；多个独立会话以标签页方式同时存在，深色模式、输入指示器、时间戳和滚动历史都已实现。

![LiveTalk 实际运行演示](docs/demo.gif)

> 上面是实际运行窗口录制（960×708，约 27 秒；192 帧原始截图压缩为约 148 帧 GIF）。录制使用内置 Mock 供应商，未提供 API Key 时界面会显示「演示模式 (Mock)」。配置真实模型后，同一界面会显示真实模型名，协议与交互完全一致。为缩短 GIF 中等待空闲的时间，演示时将 `IDLE_TIMEOUT_MS` 设为 5 秒（默认 20 秒）；流式速度保持默认 24 字/秒。

## 功能清单

| 考核要求 | 实现 |
|---|---|
| 使用 WebSocket 进行实时聊天 | 浏览器与服务端通过 `/ws` 保持一条 WebSocket 连接；所有用户消息、流式片段、打断、空闲提醒都通过该连接实时传输 |
| 会话由 AI 主动发起 | 新建会话时，服务端立即生成 AI 开场白并流式推送；第一条消息一定来自 AI |
| 慢速流式输出 | 服务端输出节拍器将任意快慢的模型流按 `STREAM_CHARS_PER_SEC` 重新节流，默认 24 字/秒，预留打断窗口 |
| 用户打断支持 | 流式过程中发送新消息即可打断。服务端中止上游请求、丢弃尚未显示的缓冲内容、把已显示内容标记为 `interrupted` |
| 完整历史上下文 | 会话、消息、时间戳、状态、打断元数据统一写入 `data/store.json`；浏览器刷新或服务端重启后可恢复 |
| 找出被打断的句子及位置 | 记录 `interruptedAt`、`interruptedChars`、`interruptedSentence`、`interruptedSentenceIndex`、`interruptedAtSentenceBoundary` |
| 打断后结合上下文和新输入 | 构造下一轮请求时注入「用户插话/中断事件」说明，模型必须回应打断并基于新消息继续，不续写未输出内容 |
| 空闲用户检测 | 每会话独立计时，在最后一次完整 AI 回复后等待 `IDLE_TIMEOUT_MS`（默认 20 秒），当前活跃会话会收到「你好，你还在吗？」一类的主动消息 |
| 多个聊天标签页 | 顶部标签栏支持新建、切换；每个会话独立 WebSocket 状态、独立历史、独立生成与独立空闲检测 |
| 聊天窗口 / 输入框 / 发送按钮 | `public/index.html` + `styles.css` + `app.js` |
| 流式消息显示 / 输入指示器 | 逐字追加、闪烁光标、「AI 正在输入…」、标签页生成中圆点 |
| 可滚动历史 / 时间戳 / 深色模式 | 自动滚动与「回到最新」按钮、每条消息时间、默认深色并支持浅色切换 |
| 交付成果 | Git 仓库、本 README（含运行说明、架构图、演示 GIF）、源码与测试 |

## 快速开始

要求：**Node.js 20 或更高版本**（推荐 Node 22+），以及 npm 或 pnpm。

```bash
npm install
# 或
pnpm install
```

### 配置模型（可选，但不配置时只有演示模式）

```bash
cp .env.example .env          # Git Bash / macOS / Linux
# Windows PowerShell:
Copy-Item .env.example .env
```

编辑 `.env`。最常用的是 OpenAI 兼容的流式 Chat Completions 接口：

```dotenv
AI_PROVIDER=auto
AI_API_KEY=your_api_key_here
AI_BASE_URL=https://api.openai.com/v1
AI_MODEL=gpt-4o-mini
```

也可以换成 Gemini 或 DeepSeek（都走 OpenAI 兼容端点，代码中只需要一个 Provider 适配器）：

```dotenv
# Google Gemini
AI_PROVIDER=openai
AI_API_KEY=your_gemini_api_key
AI_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai
AI_MODEL=gemini-2.0-flash

# DeepSeek
AI_PROVIDER=openai
AI_API_KEY=your_deepseek_api_key
AI_BASE_URL=https://api.deepseek.com
AI_MODEL=deepseek-chat
```

`AI_PROVIDER` 的取值：

- `auto`（默认）：有 `AI_API_KEY` 就用真实模型，没有就用内置 Mock；
- `openai`：强制使用 OpenAI 兼容接口，没有 Key 时启动会报错；
- `mock`：强制使用内置的确定性流式 Mock，适合离线演示和自动化测试。

> **不要把 `.env` 提交到仓库**。`.gitignore` 已忽略 `.env`、`.env.*`（`.env.example` 除外）。真实 API Key 只保存在服务端，不会下发到浏览器。`GET /api/health` 也不会返回 Key。

### 启动

```bash
npm start
# 或
pnpm start
```

打开 <http://127.0.0.1:3000>。未配置 Key 时控制台会明确提示 `Mock 演示模式`。

### 测试

```bash
npm test
```

测试不依赖外部服务：使用内置 Mock 覆盖了完整 WebSocket/WS 行为，并用本地临时 HTTP 服务验证 OpenAI 兼容 SSE 分片解析。当前包含：

1. AI 主动开场、慢速流式、用户打断、断点记录、空闲跟进和持久化；
2. 分片 SSE 流的 OpenAI 兼容 Provider 解析；
3. 数据目录自动创建；
4. 服务端重启后的会话历史恢复。

### 配置项

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `3000` | HTTP + WebSocket 端口 |
| `HOST` | `127.0.0.1` | 监听地址；局域网演示可设为 `0.0.0.0` |
| `AI_PROVIDER` | `auto` | `auto` / `openai` / `mock` |
| `AI_API_KEY` | 空 | 真实模型 Key；为空且 `AI_PROVIDER=auto` 时使用 Mock |
| `AI_BASE_URL` | `https://api.openai.com/v1` | OpenAI 兼容端点前缀 |
| `AI_CHAT_PATH` | `/chat/completions` | Chat Completions 路径；兼容服务路径不同时覆盖 |
| `AI_MODEL` | `gpt-4o-mini` | 模型名 |
| `AI_MAX_TOKENS` | `320` | 单次模型输出上限 |
| `AI_TEMPERATURE` | `0.8` | 采样温度 |
| `AI_PROVIDER_LABEL` | 自动推断 | 界面上显示的供应商名称（可选） |
| `STREAM_CHARS_PER_SEC` | `24` | 服务端节流速度；越小越慢、越容易打断 |
| `IDLE_TIMEOUT_MS` | `20000` | 最后一条完整 AI 回复后的空闲等待时间 |
| `IDLE_MAX_NUDGES` | `1` | 一次沉默期内最多主动问候几次，`0` 表示关闭 |
| `MAX_USER_CHARS` | `2000` | 单条用户消息最大长度 |
| `DATA_DIR` | `data` | 持久化目录，数据写入 `DATA_DIR/store.json` |
| `HEARTBEAT_MS` | `30000` | WebSocket ping 周期 |
| `LOG_EVENTS` | `true` | 是否输出服务端事件日志 |

## 使用与演示

1. 打开页面，AI 自动发出第一句问候；输入框上方出现「AI 正在输入…」，发送按钮在生成中显示为「插话」，标签页有生成圆点。
2. 输入任意内容发送，AI 逐字流式回复。
3. **在 AI 回复过程中直接输入另一句话并发送**：旧回复立刻停止，保留已显示的部分；气泡下方显示：
   - `已打断 · 已输出 N 个字符`
   - `断点在第 N 句` 或 `位于句间（前 N 句完整）`
   - `断点句：…`
4. AI 的新回复会先回应打断，然后结合新消息继续。
5. 什么都不做等待空闲时间，AI 会主动发来「你好，你还在吗？」（消息带「主动跟进」标记）；用户一说话，空闲计数重置。
6. 点击右上角「＋ 新对话」打开独立会话，在标签栏切换；每个标签分别保留自己的历史。
7. 右上角太阳/月亮按钮切换深色/浅色模式；刷新页面后会话和当前标签会恢复。
8. 断开网络或重启服务端后，浏览器会指数退避重连，并通过 `client:sync` 重新同步全部会话快照。

## 架构图

```mermaid
flowchart LR
  subgraph Browser["浏览器 (public/)"]
    UI["聊天界面<br/>多标签 · 流式渲染 · 深色模式"]
    WSClient["WebSocket 客户端<br/>同步 · 重连 · 自动滚底"]
    UI <--> WSClient
  end

  subgraph Server["Node.js 服务端 (server/)"]
    HTTP["HTTP 静态服务<br/>GET /api/health"]
    WSS["WebSocket /ws<br/>事件分发"]
    Sessions["会话管理器<br/>订阅 · 活跃会话 · 空闲计时器"]
    Pacing["输出节拍器<br/>STREAM_CHARS_PER_SEC"]
    Context["上下文构建<br/>SYSTEM_PROMPT<br/>+ 中断事件注入"]
    Store[("data/store.json<br/>原子写入")]
    WSS <--> Sessions
    Sessions <--> Store
    Sessions --> Context
    Context --> Provider
    Provider --> Pacing
    Pacing --> WSS
  end

  subgraph AI["流式 AI 供应商"]
    Provider["Provider 适配器<br/>OpenAI 兼容 SSE / Mock"]
    Model["OpenAI / Gemini / DeepSeek 等<br/>流式 Chat Completions"]
    Provider --> Model
  end

  UI <-->|"WebSocket /ws"| WSS
  UI -->|"GET /"| HTTP
```

一次打断的时序：

```mermaid
sequenceDiagram
  participant U as 用户
  participant C as 浏览器
  participant S as Node.js 服务端
  participant M as 流式 LLM

  C->>S: session:create
  S-->>C: session:created
  S->>M: 系统提示 + 开场指令
  M-->>S: 模型流式分片
  loop 服务端按 24 字/秒节流
    S-->>C: assistant:delta
  end

  U->>C: 在输出过程中发送新消息
  C->>S: message:send
  S-->>C: assistant:interrupted<br/>{content, interruptedAt, interruptedChars,<br/>interruptedSentence, interruptedSentenceIndex}
  S-->>C: user:message
  S->>M: 历史 + 中断事件说明 + 新消息
  M-->>S: 新回复
  S-->>C: assistant:start / delta / done
```

### 目录结构

```text
live-talk/
├─ server/
│  ├─ index.js        # 启动入口、.env 加载、优雅退出
│  ├─ app.js          # HTTP + WebSocket、会话/订阅、节拍器、空闲计时、持久化
│  ├─ ai.js           # OpenAI 兼容 SSE 适配器 + Mock Provider
│  ├─ prompt.js       # 系统提示词与中断事件上下文构建
│  ├─ store.js        # JSON 持久化、崩溃恢复、摘要列表
│  ├─ config.js       # 环境变量与默认值
│  └─ text.js         # 打断位置/断句分析、标题生成
├─ public/
│  ├─ index.html      # 页面骨架
│  ├─ styles.css      # 深色/浅色主题、响应式布局、动效
│  ├─ app.js          # WebSocket 客户端、会话标签、流式 DOM 更新
│  └─ favicon.svg
├─ tests/
│  └─ session-flow.test.js
├─ scripts/
│  ├─ record-demo.mjs # 用 Playwright 录制真实浏览器操作帧
│  ├─ build-gif.py    # Pillow 把帧合成为 GIF
│  ├─ ui-qa.mjs       # 浏览器端完整交互回归
│  └─ browser-server.mjs
├─ docs/
│  ├─ demo.gif        # README 顶部的实际运行演示
│  └─ ai-chat-*.png   # 待提交者补充的真实 AI 交流截图
├─ .env.example
├─ package.json
└─ README.md
```

## 关键实现

### 1. 打断与断点

打断不是简单取消请求。每次收到 `message:send` 时，服务端按以下顺序处理：

1. 若该会话有正在进行的 AI 回复，则立即取消 `AbortController`、停止节拍器；
2. **只保留已经通过 `assistant:delta` 发到浏览器并显示出来的字符**；模型已经生成但还留在服务端缓冲区里的字符全部丢弃；
3. 对保留内容计算断点：

```js
{
  interruptedAt: text.length,              // JS 字符串偏移，用于切片
  interruptedChars: [...text].length,      // 面向用户的字符数（含 emoji 安全处理）
  interruptedSentence: "我的第一反应是",     // 断点所在的未完成句子
  interruptedSentenceIndex: 2,             // 第几句
  interruptedAtSentenceBoundary: false     // 是否恰好断在句间
}
```

4. 将状态标为 `interrupted`，记录 `interruptedBy`（新用户消息 id）、`interruptedReason`、`finishedAt`，持久化并广播 `assistant:interrupted`；
5. 将用户新消息追加进历史，再构造下一轮上下文。

构造请求时，`server/prompt.js` 会把下面这段说明注入到打断后的那条用户消息前（不会污染可见聊天记录，也不会把内部标记存进用户原文）：

```text
[用户插话/中断事件] 你上一条回复在输出到第 23 个字符时被用户打断。
断点在第 2 句，目前只写到「我的第一反应是：不要急着把所有事」。
被打断后的后续内容不存在，请不要续写上一条回复。
请先自然地回应这次打断，再回答用户下面的新消息。
```

因此，下一次请求同时具备：完整历史、已显示的部分回复、断点位置、断点所在句子、用户的新消息。模型会先回应打断，再展开新方向。

### 2. 服务端节流

不同模型的流式速度差异很大，直接转发可能快到来不及打断。`server/app.js` 把 Provider 输出先放进 `run.buffer`，再由 50ms 一次的节拍器按 `STREAM_CHARS_PER_SEC` 消费：

- 平均每秒只向浏览器释放固定字符数；
- 中文、emoji 按码点切分，不会切坏代理对；
- 模型暂时没有新分片时不会累积「突发信用」，因此首个字也不会一次性冲出；
- 打断时只需停止节拍器并丢弃缓冲区，能保证断点严格对应「用户实际看到的内容」；
- 对 Mock 和真实模型一视同仁，因此演示效果可复现。

### 3. 空闲检测

每个会话独立维护空闲计时器：

- 只有**当前活跃标签**且至少有一个订阅该会话的 WebSocket 时才会触发；
- 只有最后一条消息是**完整结束的 AI 回复**时才开始计时（被打断、出错或仍在生成时不插话）；
- 触发后发送 `assistant:start (trigger: "idle")`，让模型生成一句主动问候，消息带 `主动跟进` 标记；
- 每次用户发送消息都会取消计时、`idleNudges` 清零；
- `IDLE_MAX_NUDGES` 限制连续主动问候次数，避免无限打扰。

### 4. 多会话与重连

- 浏览器页面只建立一条 WebSocket，用 `sessionId` 复用/复用所有会话事件；
- 服务端为每个会话维护订阅集合、活跃会话标记和独立 `activeRun`/空闲计时器；
- 隐藏标签的生成仍然继续，完成后会标记未读小圆点；
- 连接断开后客户端按 500ms → 1s → 2s → 4s → 8s 退避重连；重连后 `client:sync` 一次性拉取所有打开会话的快照，流式中的消息也能继续收到剩余 `assistant:delta`；
- 服务端使用 ping/pong 心跳清理失效连接。

### 5. WebSocket 协议

客户端 → 服务端：

| 事件 | 载荷 | 说明 |
|---|---|---|
| `client:sync` | `sessionIds[]`, `activeSessionId` | 重连后订阅并同步快照 |
| `session:create` | — | 创建会话，服务端自动生成开场白 |
| `session:select` | `sessionId` | 切换当前活跃标签（用于空闲检测） |
| `session:delete` | `sessionId` | 关闭并删除会话 |
| `message:send` | `sessionId`, `text` | 发送用户消息；如正在生成则先打断 |
| `ping` | — | 应用层心跳 |

服务端 → 客户端：

| 事件 | 说明 |
|---|---|
| `hello` | 会话摘要与运行配置 |
| `session:snapshot` / `sync:done` | 重连同步阶段的全量快照与完成标记 |
| `session:created` / `session:deleted` / `session:updated` | 会话生命周期与标题/生成状态 |
| `user:message` | 用户消息已落库并广播 |
| `assistant:start` | 开始一条 AI 消息；带 `trigger`（`greeting` / `reply` / `idle`） |
| `assistant:delta` | 已节流的一个输出片段 |
| `assistant:interrupted` | 被打断，附带断点元数据 |
| `assistant:done` / `assistant:error` | 正常完成 / 上游错误 |
| `error` | 请求级错误 |

### 6. 持久化与恢复

- `data/store.json` 以 `{ version, savedAt, sessions[] }` 保存全部会话；
- 每次消息追加、打断、完成、删除都会原子写入（先写 `.tmp` 再重命名）；
- 如果服务端在流式过程中崩溃，下次启动会把遗留的 `streaming` 消息自动转为 `interrupted`，并用相同算法补全断点元数据；
- 会话消息包含 `createdAt`、`finishedAt`、`status`、`trigger`、打断元数据和模型提供方信息。

## 开发脚本

- `scripts/ui-qa.mjs`：在真实浏览器里走一遍新建会话 → 流式 → 打断 → 断点提示 → 空闲跟进 → 多标签 → 刷新恢复 → 主题切换；
- `scripts/record-demo.mjs` + `scripts/build-gif.py`：重新生成 `docs/demo.gif`；
- 使用真实浏览器脚本需要安装 Playwright 的浏览器，或通过 `BROWSER_WS_ENDPOINT` 连接一个已启动的无头 Chrome：

```bash
npm run demo
python scripts/build-gif.py
```

## 限制与可扩展方向

- 当前是单机单用户演示：没有账号、登录和权限隔离。若要公网部署，必须先加认证和每用户数据隔离；
- JSON 文件存储适合演示和单进程；高并发/多实例应换成 SQLite/Postgres，并把会话锁与流式任务外置；
- 仅支持 OpenAI 兼容的 Chat Completions 流式接口；如要支持 Anthropic 原生接口，需要在 `server/ai.js` 增加适配器；
- 空闲检测与「活跃会话」绑定：隐藏标签不会主动追问，这符合多会话场景，但如需后台会话也提醒，可去掉活跃标签判断；
- AI 回复以纯文本呈现，没有 Markdown/代码块渲染，符合实时语音电话式对话的简洁感；
- Mock 用于离线演示和自动化测试，不代表真实模型能力；在 `.env` 配置真实 Key 后同一协议直接使用真实流式模型。

## 提交清单

- [x] 第四方向 A1 源码与配置（WebSocket、流式、打断、断点上下文、空闲跟进、多标签）
- [x] README：项目简介、安装/运行方法、测试方法
- [x] 架构图（系统架构 + 打断时序图）
- [x] 实际运行演示 GIF（嵌入本文顶部）
- [x] 自动化测试通过（Mock + OpenAI 兼容 SSE 适配器）
- [x] 本地 Git 仓库与真实开发提交记录
- [x] 3 张真实 AI 交流截图（见最后一节）
- [x] public GitHub 仓库：<https://github.com/wshuo0213-web/my-project>

## 真实 AI 交流截图

以下 3 张截图来自本人完成本题过程中与 AI 的真实对话，按对话发生的时间顺序排列，依次覆盖范围判断、可用性验证和提交准备。截图未合成、未伪造，包含本人的输入与 AI 的完整回复。

**1. 范围判断：明确只做第四方向的 A1**

![范围判断：明确只做第四方向的 A1](docs/ai-chat-1.png)

**2. 可用性验证：要求交付可运行的 LiveTalk 并进行真实对话**

![可用性验证：要求交付可运行的 LiveTalk 并进行真实对话](docs/ai-chat-2.png)

**3. 提交准备：确认 GitHub 仓库的含义和公开提交方式**

![提交准备：确认 GitHub 仓库的含义和公开提交方式](docs/ai-chat-3.png)
