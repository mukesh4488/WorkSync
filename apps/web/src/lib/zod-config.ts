import { z } from 'zod';

/**
 * Zod normally probes whether the browser allows `new Function(...)` and, if it does, compiles
 * faster validators with it. The production site's Content-Security-Policy forbids that (no
 * `unsafe-eval`), and the probe itself would be reported as a policy violation on every page load.
 * Turning the compiler off gives the same results with the ordinary (slightly slower) validators.
 * This file must be imported before any schema is created, so it is the first import of main.tsx.
 */
z.config({ jitless: true });
