'use strict';
// Reads the S6 logs: retention batches (t0/t1 in ms) and the backups' "maintenance lock taken/released" log lines.
const fs = require('fs'), path = require('path');
const dir = process.argv[2];
const lines = (f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const batches = ['ws-s4v-ret-a', 'ws-s4v-ret-b'].flatMap((c) => lines(`s6-${c}.jsonl`).filter((o) => o.event === 'BATCH'));
const windows = [];
for (let i = 1; i <= 4; i++) {
  const l = lines(`s6-backup-${i}.jsonl`);
  const taken = l.find((o) => o.msg === 'maintenance lock taken'), rel = l.find((o) => o.msg === 'maintenance lock released');
  if (taken && rel) windows.push({ backup: i, taken: taken.time, released: rel.time, heldMs: rel.time - taken.time, waitedMs: taken.waitedMs });
}
const committed = batches.filter((b) => b.outcome === 'committed');
const SLACK = 10;
const interiorOverlaps = committed.filter((b) => windows.some((w) => b.t1 > w.taken && b.t1 < w.released - SLACK)).length;
const tailCommits = committed.filter((b) => windows.some((w) => b.t1 > w.released - SLACK && b.t1 < w.released)).map((b) => windows.map((w) => w.released - b.t1).filter((d) => d > 0 && d < SLACK)[0]);
const wl = fs.existsSync(path.join(dir, 's6-witness.txt')) ? fs.readFileSync(path.join(dir, 's6-witness.txt'), 'utf8').split('\n').filter(Boolean).map((l) => l.split('|').map(Number)) : [];
const witness = { samples: wl.length, deleteActive: wl.filter((r) => r[0] > 0).length, deleteWithoutKey: wl.filter((r) => r[1] > 0).length, backupHolds: wl.filter((r) => r[2] > 0).length, deleteWhileBackupHolds: wl.filter((r) => r[0] > 0 && r[2] > 0).length };
const overlaps = committed.filter((b) => windows.some((w) => b.t1 > w.taken && b.t1 < w.released)).length;
const inWindow = batches.filter((b) => windows.some((w) => b.t1 > w.taken && b.t1 < w.released));
console.log(JSON.stringify({
  batches: batches.length, committed: committed.length, busy: batches.filter((b) => b.outcome === 'busy').length,
  errors: batches.filter((b) => b.outcome === 'error').length, deleted: committed.reduce((a, b) => a + b.removed, 0),
  committedWithRows: committed.filter((b) => b.removed > 0).length,
  backupWindows: windows, overlaps, interiorOverlaps, tailCommitsMsBeforeReleaseLog: tailCommits, witness, batchesEndingInsideAWindow: inWindow.length, busyInsideWindows: inWindow.filter((b) => b.outcome === 'busy').length,
}, null, 1));
