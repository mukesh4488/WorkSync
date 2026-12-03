/**
 * Live updates must never wipe out what you are typing. Called when the saved value may have
 * changed (because someone else edited it):
 *  - nothing new on the server            -> keep the draft
 *  - you have not touched the draft       -> follow the server's new value
 *  - you are in the middle of editing     -> KEEP your draft and flag a conflict, so the screen
 *                                            can warn that saving will replace their change
 */
export function syncDraft(
  draft: string,
  seenServerValue: string,
  serverValue: string,
): { draft: string; conflict: boolean } {
  if (serverValue === seenServerValue) return { draft, conflict: false };
  if (draft === seenServerValue) return { draft: serverValue, conflict: false };
  return { draft, conflict: true };
}
