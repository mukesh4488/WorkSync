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
