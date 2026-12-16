'use strict';
// Backup side: takes the REAL backup/restore maintenance lock (apps/backup maintenance-lock.js, through psql) and holds it.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (o) => process.stdout.write(JSON.stringify({ time: Date.now(), who: 'backup-holder', ...o }) + '\n');
const { acquireMaintenanceLock } = require('/app/apps/backup/dist/maintenance-lock.js');
const log = { info: (m, f) => out({ log: 'info', msg: m, ...f }), warn: (m, f) => out({ log: 'warn', msg: m, ...f }), error: (m, f) => out({ log: 'error', msg: m, ...f }) };
(async () => {
  const lock = await acquireMaintenanceLock({ bin: 'psql', env: process.env }, { waitMs: Number(process.env.WAIT_MS || 0), log });
  out({ event: 'HOLDING' });
  await sleep(Number(process.env.HOLD_MS || 0));
  lock.assertHeld();
  await lock.release();
  out({ event: 'RELEASED' });
})().catch((e) => { out({ event: 'NOT_ACQUIRED', name: e && e.name, message: String(e && e.message).slice(0, 300) }); process.exit(3); });
