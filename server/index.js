import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createApp } from './app.js';
import { loadConfig, loadEnvFile } from './config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

async function main() {
  loadEnvFile(path.join(rootDir, '.env'));
  const config = loadConfig({ rootDir });
  const app = createApp({ rootDir, config });

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      app.server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      app.server.off('error', onError);
      resolve();
    };
    app.server.once('error', onError);
    app.server.once('listening', onListening);
    app.server.listen(config.port, config.host);
  });

  const address = app.server.address();
  const port =
    address && typeof address === 'object' ? address.port : config.port;
  const visibleHost =
    config.host === '0.0.0.0' || config.host === '::' ? 'localhost' : config.host;

  console.log('');
  console.log('LiveTalk — 实时流式 AI 聊天');
  console.log(`  URL:        http://${visibleHost}:${port}`);
  console.log(`  AI:         ${app.provider.label} · ${app.provider.model}`);
  if (app.provider.kind === 'mock') {
    console.log(
      '  Mode:       Mock 演示模式（未检测到 AI_API_KEY；在 .env 中配置真实模型即可切换）',
    );
  }
  console.log(
    `  Streaming:  ${app.config.streamCharsPerSec} chars/sec (slow-paced so it can be interrupted)`,
  );
  console.log(
    `  Idle:       ${app.config.idleTimeoutMs} ms, up to ${app.config.idleMaxNudges} follow-up(s)`,
  );
  console.log(
    `  Data:       ${path.relative(rootDir, app.config.dataDir) || '.'}/store.json`,
  );
  console.log('  Stop:       Ctrl+C');
  console.log('');

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[server] ${signal} received, saving state and shutting down...`);
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(
      `[server] Port is already in use. Set PORT in .env or start with another port. (${error.message})`,
    );
  } else {
    console.error(`[server] Failed to start: ${error.message}`);
  }
  process.exit(1);
});
