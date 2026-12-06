import { createLogger } from './logger';

function capture(level?: string) {
  const lines: string[] = [];
  const log = createLogger(
    'collaboration',
    level,
    (l) => lines.push(l),
    () => 1_700_000_000_000,
  );
  return { log, lines, parsed: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

describe('structured logger', () => {
  it('writes one JSON object per line with level, time, service and message', () => {
    const { log, lines, parsed } = capture('info');
    log.info('hello', { port: 4001 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('\n');
    expect(parsed()[0]).toMatchObject({
      level: 30,
      time: 1_700_000_000_000,
      service: 'collaboration',
      msg: 'hello',
      port: 4001,
    });
    expect(parsed()[0]?.pid).toBe(process.pid);
  });

  it('uses the same numeric levels as the API logs', () => {
    const { log, parsed } = capture('debug');
    log.debug('d');
    log.info('i');
    log.warn('w');
    log.error('e');
    log.fatal('f');
    expect(parsed().map((l) => l.level)).toEqual([20, 30, 40, 50, 60]);
  });

  it('drops messages below the configured level', () => {
    const { log, parsed } = capture('warn');
    log.debug('d');
    log.info('i');
    log.warn('w');
    log.error('e');
    expect(parsed().map((l) => l.msg)).toEqual(['w', 'e']);
  });

  it('treats an unknown or missing level as info, and "silent" as nothing', () => {
    const unknown = capture('verbose');
    unknown.log.debug('d');
    unknown.log.info('i');
    expect(unknown.parsed().map((l) => l.msg)).toEqual(['i']);
    const missing = capture(undefined);
    missing.log.info('i');
    expect(missing.lines).toHaveLength(1);
    const silent = capture('silent');
    silent.log.fatal('f');
    expect(silent.lines).toHaveLength(0);
  });

  it('keeps a message with quotes and line breaks on a single line', () => {
    const { log, lines, parsed } = capture();
    log.error('bad "thing"\nsecond line');
    expect(lines).toHaveLength(1);
    expect(parsed()[0]?.msg).toBe('bad "thing"\nsecond line');
  });

  it('does not let extra fields overwrite the message, level or service', () => {
    const { log, parsed } = capture();
    log.info('real', { msg: 'fake' });
    expect(parsed()[0]?.msg).toBe('real');
  });
});
