import { SetMetadata } from '@nestjs/common';

export const SKIP_CSRF_KEY = 'skipCsrf';

/**
 * For routes called by another server (like GitHub's webhooks), not by our own web page. Such a
 * caller cannot send our browser-only header, and has no cookie to be tricked into using. The
 * route must prove itself another way (here: a signature), and must also be @Public().
 */
export const SkipCsrf = () => SetMetadata(SKIP_CSRF_KEY, true);
