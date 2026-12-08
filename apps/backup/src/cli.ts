/**
 * Command line of the backup tool (the `backup` container's entrypoint).
 *
 *   backup                       one backup now (exit 0 only if it completed and was read back)
 *   list                         the backups in the offsite destination
 *   verify [id|latest]           download a backup and prove it intact (size, checksum, decryption)
 *   status [--max-age-hours N]   exit 1 if the newest complete backup is older than N hours (default BACKUP_MAX_AGE_HOURS, 26)
 *   retention-plan               which backups the 7-daily + 4-weekly policy keeps (read only: nothing is deleted)
 *   restore [id|latest] [--only database|files] [--dry-run] [--allow-non-empty] [--replace-live-data]
 *   daemon                       run the daily schedule (the compose service)
 *   health                       exit 0/1 from the daemon's state file (container health check)
 *   help
 *
 * Exit codes: 0 success, 1 failure, 2 wrong settings or usage, 3 refused for safety.
 */
import { buildBackupDeps, buildCatalogContext, buildRestoreDeps } from './app';
import { runBackup } from './backup';
import { listBackups, verifyBackup } from './catalog';
import { loadSchedule } from './config';
import { isHealthy, readStateFile, runDaemon, saveStateFile, withDeadline } from './daemon';
import { ConfigError, IntegrityError, SafetyError } from './errors';
import { createLogger } from './log';
import { planRetention } from './retention';
import { runRestore, selectBackup } from './restore';

const log = createLogger();

function flag(args: string[], name: string): boolean {
  return args.includes(name);
}

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function positional(args: string[]): string | undefined {
  const valueOf = new Set(['--only', '--max-age-hours']);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (valueOf.has(arg)) i += 1;
    else if (!arg.startsWith('--')) return arg;
  }
  return undefined;
}

function print(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

async function main(argv: string[]): Promise<number> {
  const [command = 'help', ...args] = argv;
  const env = process.env;
  switch (command) {
    case 'backup': {
      const schedule = loadSchedule(env);
      const manifest = await runBackup(buildBackupDeps(env, log, schedule.verifyAfter));
      print({
        backupId: manifest.backupId,
        objects: manifest.files.objectCount,
        artifacts: manifest.artifacts,
      });
      return 0;
    }
    case 'list': {
      const { store, prefix, master } = buildCatalogContext(env);
      const entries = await listBackups(store, prefix, master);
      print(
        entries.map((e) => ({
          id: e.id,
          state: e.state,
          ...(e.manifest
            ? {
                objects: e.manifest.files.objectCount,
                encryptedBytes: e.manifest.artifacts.reduce((sum, a) => sum + a.bytes, 0),
                migrations: e.manifest.database.migrations.length,
                keyId: e.manifest.keyId,
              }
            : { problem: e.problem }),
        })),
      );
      return 0;
    }
    case 'verify': {
      const { store, prefix, master } = buildCatalogContext(env);
      const chosen = selectBackup(
        await listBackups(store, prefix, master),
        positional(args) ?? 'latest',
      );
      await verifyBackup(store, prefix, chosen.manifest, master, log);
      print({
        backupId: chosen.id,
        verified: true,
        files: chosen.manifest.artifacts.map((a) => a.name),
      });
      return 0;
    }
    case 'status': {
      const maxHours = Number(option(args, '--max-age-hours') ?? loadSchedule(env).maxAgeHours);
      if (!Number.isFinite(maxHours) || maxHours <= 0) {
        throw new ConfigError('--max-age-hours must be a positive number');
      }
      const { store, prefix, master } = buildCatalogContext(env);
      const entries = await listBackups(store, prefix, master);
      const latest = entries.find((e) => e.state === 'complete');
      const ageHours = latest ? (Date.now() - latest.createdAt.getTime()) / 3_600_000 : null;
      const ok = ageHours !== null && ageHours <= maxHours;
      // Runs that failed part-way leave files without a manifest. A failure before anything was
      // uploaded leaves nothing, so this count is a hint, never proof that nothing failed (the
      // container health check, which keeps a failure count, sees those).
      const incompleteSinceLatest = entries.filter(
        (e) => e.state === 'incomplete' && (!latest || e.createdAt > latest.createdAt),
      ).length;
      print({
        ok,
        latestBackupId: latest?.id ?? null,
        ageHours: ageHours === null ? null : Number(ageHours.toFixed(2)),
        maxAgeHours: maxHours,
        incompleteSinceLatest,
        reason:
          latest === undefined
            ? 'no complete backup in the destination'
            : ok
              ? 'the newest complete backup is within the limit'
              : `the newest complete backup is older than ${maxHours} h`,
      });
      return ok ? 0 : 1;
    }
    case 'retention-plan': {
      const { store, prefix, master } = buildCatalogContext(env);
      const complete = (await listBackups(store, prefix, master)).filter(
        (e) => e.state === 'complete',
      );
      const plan = planRetention(complete, new Date());
      print({
        ...plan,
        note: 'read only: this tool never deletes a backup; pruning is not enabled (ADR-040)',
      });
      return 0;
    }
    case 'restore': {
      const deps = buildRestoreDeps(env, log);
      const only = option(args, '--only');
      if (only !== undefined && only !== 'database' && only !== 'files') {
        throw new ConfigError('--only must be "database" or "files"');
      }
      const report = await runRestore(deps, {
        backup: positional(args) ?? 'latest',
        ...(only ? { only } : {}),
        allowNonEmpty: flag(args, '--allow-non-empty'),
        replaceLive: flag(args, '--replace-live-data'),
        dryRun: flag(args, '--dry-run'),
      });
      print(report);
      return 0;
    }
    case 'daemon': {
      const schedule = loadSchedule(env);
      const deps = buildBackupDeps(env, log, schedule.verifyAfter); // fails now if anything is misconfigured
      const { store, prefix, master } = buildCatalogContext(env);
      // A run cut short by a stop leaves files without a manifest: an incomplete backup, never used.
      for (const signal of ['SIGTERM', 'SIGINT'] as const)
        process.once(signal, () => process.exit(0));
      log.info('backup service started', {
        schedule: `${String(schedule.hourUtc).padStart(2, '0')}:${String(schedule.minuteUtc).padStart(2, '0')} UTC`,
      });
      await runDaemon({
        hour: schedule.hourUtc,
        minute: schedule.minuteUtc,
        retryMinutes: schedule.retryMinutes,
        latestBackupAt: async () =>
          (await listBackups(store, prefix, master)).find((e) => e.state === 'complete')
            ?.createdAt ?? null,
        run: () =>
          withDeadline(
            runBackup(deps).then((result) => result.backupId),
            schedule.runTimeoutMinutes * 60_000,
            () => {
              log.error('backup run exceeded its time limit; exiting so the service restarts', {
                limitMinutes: schedule.runTimeoutMinutes,
              });
              process.exit(1);
            },
          ),
        now: () => new Date(),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 3_600_000))),
        saveState: (state) => saveStateFile(schedule.stateFile, state),
        log,
        stopped: () => false,
      });
      return 0;
    }
    case 'health': {
      const schedule = loadSchedule(env);
      const state = readStateFile(schedule.stateFile);
      const result = state
        ? isHealthy(state, new Date(), schedule.maxAgeHours, 120, schedule.unhealthyAfterFailures)
        : { healthy: false, reason: 'no state file yet' };
      process.stdout.write(`${result.healthy ? 'healthy' : 'unhealthy'}: ${result.reason}\n`);
      return result.healthy ? 0 : 1;
    }
    default:
      process.stdout.write(
        'usage: backup | list | verify [id|latest] | status [--max-age-hours N] | retention-plan\n' +
          '       | restore [id|latest] [--only database|files] [--dry-run] [--allow-non-empty] [--replace-live-data]\n' +
          '       | daemon | health\n',
      );
      return command === 'help' ? 0 : 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: Error) => {
    log.error(error.message, { kind: error.name });
    process.exit(
      error instanceof ConfigError
        ? 2
        : error instanceof SafetyError
          ? 3
          : error instanceof IntegrityError
            ? 1
            : 1,
    );
  },
);
