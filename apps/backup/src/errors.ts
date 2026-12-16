/** Wrong or missing settings. Messages never contain a secret value. Exit code 2. */
export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

/** Backup data that is damaged, truncated, forged or made with another key. */
export class IntegrityError extends Error {
  override readonly name = 'IntegrityError';
}

/** A refusal to do something unsafe (for example restoring over a non-empty database). */
export class SafetyError extends Error {
  override readonly name = 'SafetyError';
}

/**
 * The maintenance lock (ADR-041, decision 11(a)) could not be taken: another maintenance operation holds
 * it past the wait, or its state could not be determined. Nothing was backed up or restored.
 */
export class MaintenanceLockError extends Error {
  override readonly name: string = 'MaintenanceLockError';
}

/** The lock was held and is no longer certain to be: the operation that depended on it was stopped. */
export class MaintenanceLockLostError extends MaintenanceLockError {
  override readonly name: string = 'MaintenanceLockLostError';
}
