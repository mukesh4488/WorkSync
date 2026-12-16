'use strict';
// Retention side of the separate-container verification (runs inside the worksync/api image, read-only mount).
// It calls the REAL compiled application code: RetentionService, pruneCompletedOutboxBatch and the run lock.
// RETENTION_DELETE_ENABLED is never read as "true" by this file: modes `service` and `config` report it,
// and the deletion switch of the real service stays off. Mode `batch` calls the batch function directly
// (the guard that sits above it is exercised in mode `service`); it only ever sees the disposable test database.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (o) => process.stdout.write(JSON.stringify({ time: Date.now(), who: 'retention', ...o }) + '\n');
const mode = process.argv[2];
const url = process.env.DATABASE_URL;
const num = (k, d) => (process.env[k] === undefined ? d : Number(process.env[k]));

const { createPrismaClient } = require('/app/packages/database/dist/index.js');
const { PrismaPg } = require('/app/node_modules/@prisma/adapter-pg');
const prune = require('/app/apps/api/dist/retention/outbox-prune.js');
const lock = require('/app/apps/api/dist/retention/maintenance-lock.js');

async function main() {
  if (mode === 'config') {
    out({ event: 'CONFIG', RETENTION_DELETE_ENABLED: process.env.RETENTION_DELETE_ENABLED ?? '(unset)', deleteEnabled: process.env.RETENTION_DELETE_ENABLED === 'true' });
    return;
  }
  if (mode === 'runlock' || mode === 'sessionlock') {
    // runlock: the run key (one retention run at a time). sessionlock: what a retention process of step S4 did,
    // a SESSION lock on the shared key for its whole run (mixed-version case).
    const name = mode === 'sessionlock' ? lock.MAINTENANCE_LOCK_NAME : lock.RETENTION_RUN_LOCK_NAME;
    const r = await lock.tryAcquireMaintenanceLock(url, { name, applicationName: 'ws-s4v-' + mode });
    if (!r.acquired) { out({ event: 'NOT_ACQUIRED', mode, name }); process.exitCode = 3; return; }
    out({ event: 'HOLDING', mode, name });
    await sleep(num('HOLD_MS', 0));
    await r.lock.assertHeld();
    await r.lock.release();
    out({ event: 'RELEASED', mode, name });
    return;
  }
  const prisma = createPrismaClient(url);
  try {
    if (mode === 'service') {
      const { RetentionService } = require('/app/apps/api/dist/retention/retention.service.js');
      const cfg = { outboxCompletedDays: 30, refreshTokenGraceDays: 7, batchSize: 100, maxRowsPerRun: 1000,
        deleteEnabled: process.env.RETENTION_DELETE_ENABLED === 'true', databaseUrl: url };
      const svc = new RetentionService(prisma, cfg);
      for (const m of ['dry-run', 'apply']) {
        try {
          const r = await svc.run(m);
          out({ event: 'SERVICE_REPORT', mode: m, outcome: r.outcome, deletionEnabled: r.deletionEnabled, reason: r.reason, deleted: r.deleted, batchesRun: r.batchesRun, maintenanceLock: r.maintenanceLock });
        } catch (e) { out({ event: 'SERVICE_ERROR', mode: m, name: e.name, message: String(e.message).slice(0, 300) }); process.exitCode = 1; }
      }
      return;
    }
    if (mode === 'batch') {
      const limit = num('LIMIT', 10), loops = num('LOOPS', 1), pause = num('PAUSE_MS', 0), hold = num('HOLD_MS', 0), duration = num('DURATION_MS', 0);
      const days = 30;
      const db = { $transaction: (fn, opts) => prisma.$transaction(async (tx) => {
        const r = await fn(tx);
        if (hold > 0) { out({ event: 'IN_TX', removed: r }); await sleep(hold); }
        return r; }, opts) };
      const started = Date.now();
      for (let n = 1; duration > 0 ? Date.now() - started < duration : n <= loops; n++) {
        const [{ cutoff }] = await prisma.$queryRaw`SELECT (now() - make_interval(days => ${days}::int)) AS "cutoff"`;
        const t0 = Date.now();
        try {
          const removed = await prune.pruneCompletedOutboxBatch(db, cutoff, limit);
          out({ event: 'BATCH', n, outcome: 'committed', removed, t0, t1: Date.now() });
        } catch (e) {
          if (e && e.name === 'RetentionBusyError') out({ event: 'BATCH', n, outcome: 'busy', removed: 0, t0, t1: Date.now() });
          else { out({ event: 'BATCH', n, outcome: 'error', name: e && e.name, message: String(e && e.message).slice(0, 300), t0, t1: Date.now() }); process.exitCode = 1; }
        }
        if (pause) await sleep(pause);
      }
      return;
    }
    throw new Error('unknown mode ' + mode);
  } finally { await prisma.$disconnect(); }
}
main().catch((e) => { out({ event: 'FATAL', name: e && e.name, message: String(e && e.message).slice(0, 500) }); process.exit(1); });
