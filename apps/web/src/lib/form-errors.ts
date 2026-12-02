import type { FieldValues, Path, UseFormSetError } from 'react-hook-form';
import { ApiError } from './api';

/**
 * Shows a server error in the form. Field-level problems (e.g. "password too short")
 * appear under their input; anything else is returned as a message for a banner.
 * Returns the banner message, or null if everything was attached to fields.
 */
export function applyServerErrors<T extends FieldValues>(
  error: unknown,
  setError: UseFormSetError<T>,
  knownFields: readonly string[],
): string | null {
  if (!(error instanceof ApiError)) return 'Something went wrong. Please try again.';

  let attached = false;
  for (const detail of error.details ?? []) {
    if (knownFields.includes(detail.field)) {
      setError(detail.field as Path<T>, { type: 'server', message: detail.message });
      attached = true;
    }
  }
  if (attached) return null;
  if (error.status === 429) return 'Too many attempts. Please wait a minute and try again.';
  if (error.status >= 500) return 'The server had a problem. Please try again shortly.';
  return error.message;
}
