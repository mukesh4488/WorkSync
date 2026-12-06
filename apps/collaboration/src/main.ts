import { createPrismaClient } from '@worksync/database';
import dotenv from 'dotenv';
import path from 'node:path';
import { loadConfig } from './config';
import { createLogger } from './logger';
import { createCollaborationServer } from './server';

// Same settings file as the API (works from src/ and dist/).
dotenv.config({ path: path.resolve(__dirname, '../../../.env'), quiet: true });

// Created before the settings are read, so even a settings error is a log line (JSON, with the service name).
const logger = createLogger('collaboration', process.env.LOG_LEVEL);

async function main(): Promise<void> {
  const config = loadConfig();
  const prisma = createPrismaClient(config.DATABASE_URL);
  const log = (message: string) => logger.info(message);
  const collab = createCollaborationServer({
    prisma,
    jwtSecret: config.JWT_ACCESS_SECRET,
    webOrigin: config.WEB_ORIGIN,
    port: config.COLLABORATION_PORT,
    address: config.COLLABORATION_ADDRESS,
    log,
  });
  await collab.server.listen();
  logger.info(
    `Collaboration server listening on ws://${config.COLLABORATION_ADDRESS}:${config.COLLABORATION_PORT}`,
    { address: config.COLLABORATION_ADDRESS, port: config.COLLABORATION_PORT },
  );

  const shutdown = async () => {
    logger.info('Shutting down: saving open documents…');
    await collab.stop();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((error) => {
  logger.fatal(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
