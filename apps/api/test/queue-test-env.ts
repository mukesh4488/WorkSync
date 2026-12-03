// Imported FIRST by queue tests: a private Redis key prefix per run, so tests never touch (or
// are touched by) any other queue on the same Redis.
import { randomBytes } from 'node:crypto';

process.env.QUEUE_PREFIX = `wstest-${randomBytes(4).toString('hex')}`;
