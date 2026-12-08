/**
 * The scheduler: one backup per day at a fixed UTC time, started inside the stack so the 24-hour
 * recovery point does not depend on a cron entry on the host. If the last successful backup is older
 * than the most recent scheduled time (the service was down, or a run failed), it backs up at once;
 * after a failure it tries again every few minutes. The state file feeds the container health check.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import type { Logger } from './log';

export interface DaemonState {
  startedAt: string;
  lastAttemptAt?: string;
  /** When the newest complete backup was taken (its snapshot), the moment the recovery point is measured from. */
  lastSuccessAt?: string;
  lastCompletedAt?: string;
  /** Attempts that failed since the last success (0 or absent when the last attempt worked). */
  consecutiveFailures?: number;
  lastBackupId?: string;
  lastError?: string;
}

/** The most recent scheduled time that is not after `now`. */
export function lastSlot(now: Date, hour: number, minute: number): Date {
  const slot = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, minute),
  );
  if (slot.getTime() > now.getTime()) slot.setUTCDate(slot.getUTCDate() - 1);
  return slot;
}

export function nextSlot(now: Date, hour: number, minute: number): Date {
  const slot = lastSlot(now, hour, minute);
  slot.setUTCDate(slot.getUTCDate() + 1);
  return slot;
}

export interface DaemonOptions {
  hour: number;
  minute: number;
  retryMinutes: number;
  /** Time of the newest complete backup in the destination, or null. */
  latestBackupAt: () => Promise<Date | null>;
  /** Runs one backup and returns its id. */
  run: () => Promise<string>;
  now: () => Date;
  sleep: (milliseconds: number) => Promise<void>;
  saveState: (state: DaemonState) => void;
  log: Logger;
  stopped: () => boolean;
}

export async function runDaemon(options: DaemonOptions): Promise<void> {
  const { log } = options;
  const state: DaemonState = { startedAt: options.now().toISOString() };
  options.saveState(state);
  let lastSuccess: Date | null = null;
  try {
    lastSuccess = await options.latestBackupAt();
  } catch (error) {
    log.warn('could not read the existing backups; will back up now', {
      error: (error as Error).message,
    });
  }
  if (lastSuccess) state.lastSuccessAt = lastSuccess.toISOString();
  options.saveState(state);

  while (!options.stopped()) {
    const now = options.now();
    const due = lastSlot(now, options.hour, options.minute);
    if (lastSuccess === null || lastSuccess.getTime() < due.getTime()) {
      state.lastAttemptAt = now.toISOString();
      try {
        state.lastBackupId = await options.run();
        // The recovery point is the moment the backup started (the database is read first), not the
        // moment it finished.
        lastSuccess = now;
        state.lastSuccessAt = lastSuccess.toISOString();
        state.lastCompletedAt = options.now().toISOString();
        delete state.lastError;
        delete state.consecutiveFailures;
      } catch (error) {
        state.lastError = (error as Error).message;
        state.consecutiveFailures = (state.consecutiveFailures ?? 0) + 1;
        log.error('backup failed', {
          error: state.lastError,
          retryInMinutes: options.retryMinutes,
        });
        options.saveState(state);
        await options.sleep(options.retryMinutes * 60_000);
        continue;
      }
      options.saveState(state);
    }
    const wait =
      nextSlot(options.now(), options.hour, options.minute).getTime() - options.now().getTime();
    log.info('next backup scheduled', {
      at: nextSlot(options.now(), options.hour, options.minute).toISOString(),
    });
    await options.sleep(wait);
  }
}

export function saveStateFile(path: string, state: DaemonState): void {
  writeFileSync(path, JSON.stringify(state), { mode: 0o600 });
}

/**
 * Health check. Unhealthy when ANY of these holds, so a failing service cannot look healthy:
 *  - the newest backup is older than `maxAgeHours` (the same limit `status` uses, measured from when
 *    that backup started);
 *  - `failureLimit` attempts in a row have failed (a failure that survived a retry);
 *  - there is no success at all and the process is older than the grace period.
 * A single failed attempt that is being retried is reported in the reason but is not yet unhealthy.
 */
export function isHealthy(
  state: DaemonState,
  now: Date,
  maxAgeHours = 26,
  graceMinutes = 120,
  failureLimit = 2,
): { healthy: boolean; reason: string } {
  const failures = state.consecutiveFailures ?? 0;
  const failed =
    failures > 0
      ? `; ${failures} failed attempt(s) in a row, last: ${state.lastError ?? 'unknown'}`
      : '';
  if (state.lastSuccessAt) {
    const ageHours = (now.getTime() - new Date(state.lastSuccessAt).getTime()) / 3_600_000;
    if (ageHours > maxAgeHours) {
      return {
        healthy: false,
        reason: `last successful backup is ${ageHours.toFixed(1)} h old (limit ${maxAgeHours} h)${failed}`,
      };
    }
    if (failures >= failureLimit) {
      return {
        healthy: false,
        reason: `last successful backup ${ageHours.toFixed(1)} h ago, but the last ${failures} attempts failed${failed}`,
      };
    }
    return {
      healthy: true,
      reason: `last successful backup ${ageHours.toFixed(1)} h ago${failed}`,
    };
  }
  const youngMinutes = (now.getTime() - new Date(state.startedAt).getTime()) / 60_000;
  if (failures >= failureLimit) {
    return { healthy: false, reason: `no successful backup since start${failed}` };
  }
  return youngMinutes <= graceMinutes
    ? { healthy: true, reason: `waiting for the first backup${failed}` }
    : {
        healthy: false,
        reason: `no successful backup since start (${state.lastError ?? 'no attempt yet'})`,
      };
}

export function readStateFile(path: string): DaemonState | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as DaemonState;
  } catch {
    return null;
  }
}

/**
 * Runs `work`; if it has not finished after `milliseconds`, calls `onExpire` (the daemon passes a
 * function that ends the process, so a hung `pg_dump` or upload cannot block every later backup).
 */
export async function withDeadline<T>(
  work: Promise<T>,
  milliseconds: number,
  onExpire: () => void,
): Promise<T> {
  const timer = setTimeout(onExpire, milliseconds);
  try {
    return await work;
  } finally {
    clearTimeout(timer);
  }
}
