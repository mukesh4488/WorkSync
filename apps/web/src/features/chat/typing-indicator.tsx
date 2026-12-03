import { typingLabel, typingNames } from './chat-logic';
import { useChatLive } from './chat-live-context';

/** Expired notes are removed once a second by the live provider, so no clock is needed here.
 * "Ann is typing…" under the messages. The row keeps its height so the layout does not jump. */
export function TypingIndicator({ channelId }: { channelId: string }) {
  const { typing } = useChatLive();
  const label = typingLabel(typingNames(typing, channelId, 0));
  return (
    <p
      role="status"
      aria-live="polite"
      className="text-muted-foreground h-5 px-4 text-xs"
      data-testid="typing-indicator"
    >
      {label}
    </p>
  );
}
