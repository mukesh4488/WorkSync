// Reads the snapshots written by redis-restart-drill.sh and prints PASS/FAIL lines.
const fs = require('node:fs');
const dir = process.argv[2];
const read = (f) => JSON.parse(fs.readFileSync(`${dir}/${f}.json`, 'utf8'));
const S = (n) => read(`states-${n}`);
const E = (n) => read(`effects-${n}`);
const expected = JSON.parse(fs.readFileSync(`${dir}/expected.json`, 'utf8'));
let failed = 0;
const check = (ok, text) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${text}`);
  if (!ok) failed++;
};
const byId = (s) => Object.fromEntries(s.rows.map((r) => [r.id, r]));

const aDone = S('A-done'),
  bDone = S('B-done'),
  fin = S('final');
const aIds = new Set(aDone.rows.map((r) => r.id));
const bIds = new Set(bDone.rows.map((r) => r.id).filter((i) => !aIds.has(i)));
const finById = byId(fin);

// B: a plain restart of Redis (append-only file)
const bBefore = S('B-before-restart'),
  bAfter = S('B-after-restart');
const bQueued = bBefore.rows.filter((r) => !aIds.has(r.id));
const bQueuedIds = bQueued.map((r) => r.id);
const bSurvived = bAfter.rows.filter((r) => bQueuedIds.includes(r.id) && r.redisJob !== 'absent');
console.log(
  `B  restart: ${bQueued.length} messages DISPATCHED and queued before; ${bSurvived.length} still in Redis after the restart (states: ${[...new Set(bSurvived.map((r) => r.redisJob))].join(',')})`,
);
check(
  bQueued.every((r) => r.status === 'DISPATCHED' && r.redisJob === 'waiting'),
  'B: before the restart every message was DISPATCHED and waiting in Redis',
);
check(
  bSurvived.length === bQueued.length,
  'B: all queued jobs survived a normal Redis restart (append-only file)',
);

// C: Redis data deleted
const cBefore = S('C-before-loss'),
  cAfter = S('C-after-loss');
const known = new Set([...aIds, ...bIds]);
const cQueued = cBefore.rows.filter((r) => !known.has(r.id));
const cIds = cQueued.map((r) => r.id);
const cLost = cAfter.rows.filter((r) => cIds.includes(r.id) && r.redisJob === 'absent');
console.log(
  `C  data loss: ${cQueued.length} messages queued; ${cLost.length} absent from Redis afterwards; completed A/B jobs' Redis records after the loss: ${cAfter.rows.filter((r) => known.has(r.id) && r.redisJob !== 'absent').length}`,
);
check(
  cQueued.every((r) => r.status === 'DISPATCHED' && r.redisJob === 'waiting'),
  'C: before the loss every message was DISPATCHED and waiting in Redis',
);
check(
  cLost.length === cQueued.length,
  'C: after deleting the data volume every queued job is gone from Redis',
);
check(
  cAfter.rows.filter((r) => cIds.includes(r.id)).every((r) => r.status === 'DISPATCHED'),
  'C: the database still says DISPATCHED (no state lost)',
);

// D: SIGKILL right after the hand-over
const dAfter = S('D-after-kill');
const dNew = dAfter.rows.filter((r) => !known.has(r.id) && !cIds.includes(r.id));
const dSurvived = dNew.filter((r) => r.redisJob !== 'absent');
console.log(
  `D  kill -9: ${dNew.length} messages handed over just before the kill; ${dSurvived.length} survived in Redis, ${dNew.length - dSurvived.length} lost`,
);
check(
  dNew.every((r) => r.status === 'DISPATCHED'),
  'D: every one of them is DISPATCHED in the database',
);
const dIds = dNew.map((r) => r.id);

// Final state
const bad = fin.rows.filter((r) => r.status !== 'COMPLETED');
check(
  bad.length === 0,
  `final: every outbox row is COMPLETED (${fin.rows.length} rows; not completed: ${bad.map((r) => r.status).join(',') || 'none'})`,
);
check(
  !fin.rows.some((r) => r.status === 'PROCESSING' || r.status === 'FAILED'),
  'final: no row is PROCESSING (stuck) or FAILED',
);
check(
  fin.rows.every((r) => r.lockedBy === null),
  'final: no row still holds a lease',
);
// Completed jobs do not run again
const same = (ids, snap) =>
  ids.every((id) => {
    const a = byId(snap)[id],
      b = finById[id];
    return (
      a &&
      b &&
      a.attempts === b.attempts &&
      a.completedAt === b.completedAt &&
      b.status === 'COMPLETED'
    );
  });
check(
  same([...aIds], aDone),
  'A: the messages completed before any restart have the same attempts and completion time at the end (not run again)',
);
check(
  same([...bIds], bDone),
  'B: the messages completed after the restart have the same attempts and completion time at the end (not run again)',
);
check(
  fin.rows.filter((r) => r.attempts !== 1).length === 0,
  `every message was started exactly once overall (attempts: ${JSON.stringify(fin.rows.reduce((m, r) => ((m[r.attempts] = (m[r.attempts] || 0) + 1), m), {}))})`,
);
// Effects
const eff = E('final');
check(eff.tasks === expected.tasks, `tasks created: ${eff.tasks} (expected ${expected.tasks})`);
check(
  eff.notifications === expected.notifications,
  `notifications (task assigned): ${eff.notifications} (expected exactly ${expected.notifications}, one per assignment)`,
);
check(
  JSON.stringify(eff.githubEvents) === JSON.stringify({ PROCESSED: expected.githubEvents }),
  `GitHub events: ${JSON.stringify(eff.githubEvents)} (expected all ${expected.githubEvents} PROCESSED, none RECEIVED)`,
);
check(
  eff.githubLinks === expected.githubEvents,
  `pull-request links: ${eff.githubLinks} (expected ${expected.githubEvents}, one per delivery)`,
);
check(
  JSON.stringify(eff.workflowExecutions) === JSON.stringify({ SUCCEEDED: expected.tasks }),
  `workflow executions: ${JSON.stringify(eff.workflowExecutions)} (expected ${expected.tasks} SUCCEEDED, one per task)`,
);
check(
  eff.comments === expected.tasks,
  `automation comments: ${eff.comments} (expected ${expected.tasks}, one per execution)`,
);
// Which recovered how
const lostFinal = [
  ...cIds,
  ...dIds.filter((i) => dNew.find((r) => r.id === i).redisJob === 'absent'),
];
console.log(
  `recovery: ${lostFinal.length} messages had lost their Redis job; all ${lostFinal.every((i) => finById[i] && finById[i].status === 'COMPLETED') ? '' : 'NOT '}completed`,
);
console.log(failed === 0 ? 'ALL CHECKS PASSED' : `${failed} CHECK(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
