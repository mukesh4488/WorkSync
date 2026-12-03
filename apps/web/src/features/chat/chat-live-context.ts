import { createContext, useContext } from 'react';
import type { TypingState } from './chat-logic';

export interface ChatLiveValue {
  /** People connected right now (user ids). */
  online: ReadonlySet<string>;
  typing: TypingState;
  /** Tells the others "I am typing here" (the server limits how often). */
  sendTyping: (channelId: string) => void;
}

export const ChatLiveContext = createContext<ChatLiveValue>({
  online: new Set(),
  typing: {},
  sendTyping: () => undefined,
});

export function useChatLive(): ChatLiveValue {
  return useContext(ChatLiveContext);
}
