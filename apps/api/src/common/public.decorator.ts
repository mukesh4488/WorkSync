import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC_KEY = 'isPublic';

/** Marks a route as reachable without logging in. Every other route is private by default. */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
