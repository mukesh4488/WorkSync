import { toast } from 'sonner';
import { ApiError } from './api';

/** Shows a friendly error message for a failed action. */
export function toastError(error: unknown): void {
  if (error instanceof ApiError) {
    if (error.status === 429) toast.error('Too many attempts. Please wait a minute and try again.');
    else if (error.status >= 500)
      toast.error('The server had a problem. Please try again shortly.');
    else toast.error(error.message);
  } else {
    toast.error('Something went wrong. Please try again.');
  }
}
