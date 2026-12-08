/**
 * One JSON object per line on standard output, in the same shape as the other WorkSync services
 * (numeric level, time in milliseconds, service name, message). Nothing here ever receives a
 * secret: callers log names, sizes, counts and identifiers only.
 */
export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export function createLogger(
  write: (line: string) => void = (line) => process.stdout.write(line + '\n'),
  now: () => number = Date.now,
): Logger {
  const emit =
    (level: number) =>
    (message: string, fields?: Record<string, unknown>): void =>
      write(
        JSON.stringify({
          level,
          time: now(),
          service: 'backup',
          pid: process.pid,
          ...fields,
          msg: message,
        }),
      );
  return { info: emit(30), warn: emit(40), error: emit(50) };
}

export const silentLogger: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};
