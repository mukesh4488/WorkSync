/**
 * Preload for the REAL built worker (`node dist/worker.js`), used by the fencing tests only:
 *
 *   node --require tsx/cjs --require ./test/fixtures/frozen-worker-preload.ts dist/worker.js
 *
 * It changes nothing in the product code. Before the worker starts it
 *   1. shortens the lease and the queue's lock timings so a test does not wait a minute, and
 *   2. wraps the handlers of the message types listed in GATE_TYPES: the wrapper prints
 *      "GATED <type> <id> <attempt>" when the worker has CLAIMED the message and is about to run its
 *      handler, then waits until the file GATE_FILE exists, then runs the real handler.
 * The test freezes the process (SIGSTOP) while it waits at the gate, lets another worker take over,
 * creates the file and thaws the process (SIGCONT): the stale worker then runs the real handler.
 *
 * FAILURE PATH of the GitHub event handler (test of the fenced `markFailed`): with FAIL_GITHUB=1 the
 * handler's `process` step throws an injected error (the only thing injected: the product's own
 * `handle`, retry-limit check, `markFailed`, transaction and fence run unchanged), and with
 * MARKFAILED_GATE_FILE the real `markFailed` waits for that file after it was entered, printing
 * "GATED_MARKFAILED <outbox id> <attempt>", so the test can freeze the process exactly there.
 * ATTEMPTS sets the queue's attempt limit of this process.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const dist = process.env.WORKER_DIST!;
const gated = new Set((process.env.GATE_TYPES ?? '').split(',').filter(Boolean));
const gateFile = process.env.GATE_FILE ?? '';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const out = (line: string) => process.stdout.write(`${line}\n`);

/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-explicit-any */
const { OutboxHandlerRegistry } = require(join(dist, 'queue/outbox-handlers.js'));
const { OutboxWorker } = require(join(dist, 'queue/outbox-worker.js'));

const register = OutboxHandlerRegistry.prototype.register;
OutboxHandlerRegistry.prototype.register = function (type: string, handler: any) {
  if (!gated.has(type)) return register.call(this, type, handler);
  return register.call(this, type, async (message: any) => {
    out(`GATED ${type} ${message.id} ${message.attempt}`);
    while (!existsSync(gateFile)) await sleep(10);
    out(`RELEASED ${message.id}`);
    try {
      await handler(message);
      out(`RAN ${message.id}`);
    } catch (error) {
      out(
        `ERR ${message.id} ${(error as Error).name} ${String((error as Error).message)
          .replace(/\s+/g, ' ')
          .slice(0, 300)}`,
      );
      throw error;
    }
  });
};

if (process.env.FAIL_GITHUB === '1' || process.env.MARKFAILED_GATE_FILE) {
  const { GitHubEventHandler } = require(join(dist, 'github/github-event-handler.js'));
  if (process.env.FAIL_GITHUB === '1') {
    GitHubEventHandler.prototype.process = async function () {
      throw new Error('injected processing failure');
    };
  }
  const markFailedGate = process.env.MARKFAILED_GATE_FILE;
  if (markFailedGate) {
    const markFailed = GitHubEventHandler.prototype.markFailed;
    GitHubEventHandler.prototype.markFailed = async function (message: any, ...rest: unknown[]) {
      out(`GATED_MARKFAILED ${message.id} ${message.attempt}`);
      while (!existsSync(markFailedGate)) await sleep(10);
      out(`RELEASED_MARKFAILED ${message.id}`);
      try {
        await markFailed.call(this, message, ...rest);
        out(`MARKFAILED_DONE ${message.id}`);
      } catch (error) {
        out(`MARKFAILED_ERR ${message.id} ${(error as Error).name}`);
        throw error;
      }
    };
  }
}

const start = OutboxWorker.prototype.start;
OutboxWorker.prototype.start = function (...args: unknown[]) {
  this.config.leaseMs = Number(process.env.LEASE_MS ?? 2000);
  this.config.lockDurationMs = Number(process.env.LOCK_MS ?? 1500);
  this.config.stalledIntervalMs = Number(process.env.STALLED_MS ?? 500);
  if (process.env.ATTEMPTS) this.config.attempts = Number(process.env.ATTEMPTS);
  return start.apply(this, args);
};
