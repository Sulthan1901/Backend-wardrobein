import app from './app';
import { env } from './config/env';
import { getAiProvider } from './services/aiProvider';

const server = app.listen(env.PORT, () => {
  console.log(`WardrobeIn API berjalan di http://localhost:${env.PORT} (AI provider: ${getAiProvider().name})`);
});

const shutdown = (signal: string) => {
  console.log(`${signal} diterima, menutup server...`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
