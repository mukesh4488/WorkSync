/**
 * One JSON object per line on standard output, in the same shape as the API's logs (pino): a
 * numeric level (20 debug, 30 info, 40 warn, 50 error, 60 fatal), a time in milliseconds, the
 * name of the service and the message. Container log collectors can then read every WorkSync
 * service the same way. No dependency, no colours, nothing but facts.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'silent';

const LEVELS: Record<Exclude<LogLevel, 'silent'>, number> = {
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
};

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  fatal(message: string, fields?: Record<string, unknown>): void;
}

/** Accepts anything for `level` (it comes from the environment); unknown values mean "info". */
export function createLogger(
  service: string,
  level: string | undefined,
  write: (line: string) => void = (line) => process.stdout.write(line + '\n'),
  now: () => number = Date.now,
): Logger {
  const configured = level === 'silent' || (level && level in LEVELS) ? level : 'info';
  const threshold = configured === 'silent' ? Infinity : LEVELS[configured as keyof typeof LEVELS];
  const emit =
    (name: keyof typeof LEVELS) =>
    (message: string, fields?: Record<string, unknown>): void => {
      if (LEVELS[name] < threshold) return;
      write(
        JSON.stringify({
          level: LEVELS[name],
          time: now(),
          service,
          pid: process.pid,
          ...fields,
          msg: message,
        }),
      );
    };
  return {
    debug: emit('debug'),
    info: emit('info'),
    warn: emit('warn'),
    error: emit('error'),
    fatal: emit('fatal'),
  };
}
