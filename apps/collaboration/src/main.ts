import { createPrismaClient } from '@worksync/database';
import dotenv from 'dotenv';
import path from 'node:path';
import { loadConfig } from './config';
import { createCollaborationServer } from './server';

// Same settings file as the API (works from src/ and dist/).
dotenv.config({ path: path.resolve(__dirname, '../../../.env'), quiet: true });

async function main(): Promise<void> {
  const config = loadConfig();
  const prisma = createPrismaClient(config.DATABASE_URL);
  const log = (message: string) => console.log(`[collab] ${message}`);
  const collab = createCollaborationServer({
    prisma,
    jwtSecret: config.JWT_ACCESS_SECRET,
    webOrigin: config.WEB_ORIGIN,
    port: config.COLLABORATION_PORT,
    address: config.COLLABORATION_ADDRESS,
    log,
  });
  await collab.server.listen();
  log(
    `Collaboration server listening on ws://${config.COLLABORATION_ADDRESS}:${config.COLLABORATION_PORT}`,
  );

  const shutdown = async () => {
    log('Shutting down: saving open documents…');
    await collab.stop();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
