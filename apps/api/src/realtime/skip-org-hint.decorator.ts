import { SetMetadata } from '@nestjs/common';

export const SKIP_ORG_HINT_KEY = 'skipOrgHint';

/**
 * Chat sends its own, more precise live events, so its routes must not also trigger the generic
 * "something changed in this organization" refresh of boards and task lists.
 */
export const SkipOrgHint = () => SetMetadata(SKIP_ORG_HINT_KEY, true);
