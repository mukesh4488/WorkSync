import { useQueryClient } from '@tanstack/react-query';
import {
  RT_CHAT_CHANNELS,
  RT_CHAT_EVICTED,
  RT_CHAT_JOIN,
  RT_CHAT_LEAVE,
  RT_CHAT_MESSAGE,
  RT_CHAT_ONLINE,
  RT_CHAT_TYPING,
  TYPING_MIN_INTERVAL_MS,
  type ChannelDto,
  type ChatChannelsEvent,
  type ChatEvictedEvent,
  type ChatMessageEvent,
  type ChatOnlineEvent,
  type ChatTypingEvent,
  type RealtimeAck,
} from '@worksync/shared';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useUser } from '@/features/auth/use-auth';
import { useRealtime } from '@/features/realtime/realtime-context';
import { chatApi } from './chat-api';
import { ChatLiveContext, type ChatLiveValue } from './chat-live-context';
import {
  applyChannelEvent,
  applyMessageEvent,
  clearTyping,
  noteTyping,
  pruneTyping,
  type MessagesData,
  type TypingState,
} from './chat-logic';
import { ck, refreshChannelLists } from './use-chat';

/** More rooms than this is more than anyone reads; the rest still work through normal reloads. */
const MAX_ROOMS = 150;
const MARK_READ_DELAY_MS = 600;

/**
 * Keeps chat live while the Messages screen is open:
 *  - enters the live room of every conversation you belong to (the server checks access for each),
 *    so new messages and unread badges update without reloading;
 *  - patches the loaded history and the channel list when events arrive;
 *  - tracks who is typing and who is online;
 *  - reacts when access ends (the server tells us and we reload what we may still see).
 */
export function ChatLiveProvider({
  orgId,
  roomIds,
  activeChannelId,
  onEvicted,
  children,
}: {
  orgId: string;
  /** Conversations to keep live (normally: all the user's own). */
  roomIds: string[];
  /** The conversation on screen, if any. */
  activeChannelId: string | null;
  /** The server removed our access to this channel (null = to the whole organization). */
  onEvicted: (channelId: string | null) => void;
  children: ReactNode;
}) {
  const realtime = useRealtime();
  const socket = realtime?.socket;
  const status = realtime?.status;
  const qc = useQueryClient();
  const me = useUser().id;

  const [online, setOnline] = useState<ReadonlySet<string>>(new Set());
  const [typing, setTyping] = useState<TypingState>({});

  // Latest values for event handlers, without re-subscribing on every render.
  const live = useRef({ activeChannelId, onEvicted });
  useEffect(() => {
    live.current = { activeChannelId, onEvicted };
  });

  // ---------------------------------------------------------------- Events
  useEffect(() => {
    if (!socket) return;
    let readTimer: ReturnType<typeof setTimeout> | undefined;

    const markReadSoon = (channelId: string) => {
      clearTimeout(readTimer);
      readTimer = setTimeout(() => {
        void chatApi.markRead(orgId, channelId).catch(() => undefined);
      }, MARK_READ_DELAY_MS);
    };

    const onMessage = (event: ChatMessageEvent) => {
      const channelId = event.type === 'deleted' ? event.channelId : event.message.channelId;
      const parentId = event.type === 'deleted' ? event.parentId : event.message.parentId;
      qc.setQueryData<MessagesData>(ck.messages(orgId, channelId), (d) =>
        applyMessageEvent(d, event, null),
      );
      if (parentId) {
        qc.setQueryData<MessagesData>(ck.thread(orgId, channelId, parentId), (d) =>
          applyMessageEvent(d, event, parentId),
        );
      }
      qc.setQueryData<ChannelDto[]>(ck.channels(orgId, 'mine'), (list) =>
        applyChannelEvent(list, event, me, live.current.activeChannelId),
      );
      if (event.type === 'created') {
        setTyping((s) => clearTyping(s, channelId, event.message.author.id));
        if (channelId === live.current.activeChannelId && event.message.author.id !== me) {
          markReadSoon(channelId); // you are looking at it: it is read
        }
      } else if (event.type === 'deleted') {
        void qc.invalidateQueries({ queryKey: ck.channels(orgId, 'mine') }); // unread may have changed
      }
    };
    const onTyping = (event: ChatTypingEvent) => {
      if (event.userId !== me) setTyping((s) => noteTyping(s, event, Date.now()));
    };
    const onChannels = (event: ChatChannelsEvent) => {
      if (event.organizationId !== orgId) return;
      void refreshChannelLists(qc, orgId);
      if (event.channelId) {
        void qc.invalidateQueries({ queryKey: ck.members(orgId, event.channelId) });
      }
    };
    const onOnline = (event: ChatOnlineEvent) => {
      if (event.organizationId === orgId) setOnline(new Set(event.userIds));
    };
    const onEvictedEvent = (event: ChatEvictedEvent) => {
      if (event.organizationId !== orgId) return;
      void refreshChannelLists(qc, orgId);
      if (event.channelId) {
        qc.removeQueries({ queryKey: ck.messages(orgId, event.channelId) });
        qc.removeQueries({ queryKey: ['orgs', orgId, 'chat', 'thread', event.channelId] });
      } else {
        qc.removeQueries({ queryKey: ['orgs', orgId, 'chat', 'messages'] });
        qc.removeQueries({ queryKey: ['orgs', orgId, 'chat', 'thread'] });
      }
      live.current.onEvicted(event.channelId);
    };

    socket.on(RT_CHAT_MESSAGE, onMessage);
    socket.on(RT_CHAT_TYPING, onTyping);
    socket.on(RT_CHAT_CHANNELS, onChannels);
    socket.on(RT_CHAT_ONLINE, onOnline);
    socket.on(RT_CHAT_EVICTED, onEvictedEvent);
    return () => {
      clearTimeout(readTimer);
      socket.off(RT_CHAT_MESSAGE, onMessage);
      socket.off(RT_CHAT_TYPING, onTyping);
      socket.off(RT_CHAT_CHANNELS, onChannels);
      socket.off(RT_CHAT_ONLINE, onOnline);
      socket.off(RT_CHAT_EVICTED, onEvictedEvent);
    };
  }, [socket, orgId, qc, me]);

  // ----------------------------------------------------------- Entering rooms
  const joined = useRef(new Set<string>());
  const wanted = useMemo(() => roomIds.slice(0, MAX_ROOMS), [roomIds]);
  const wantedKey = wanted.join(',');

  useEffect(() => {
    if (!socket) return;
    if (status !== 'live') {
      joined.current.clear(); // the server forgot our rooms when the connection dropped
      return;
    }
    const wantedSet = new Set(wanted);
    for (const id of [...joined.current]) {
      if (!wantedSet.has(id)) {
        joined.current.delete(id);
        socket.emit(RT_CHAT_LEAVE, { channelId: id });
      }
    }
    for (const id of wanted) {
      if (joined.current.has(id)) continue;
      joined.current.add(id);
      socket.emit(RT_CHAT_JOIN, { organizationId: orgId, channelId: id }, (ack: RealtimeAck) => {
        if (!ack?.ok) {
          joined.current.delete(id); // no access (any more): the list reload will drop it
          void refreshChannelLists(qc, orgId);
        }
      });
    }
    // `wanted` is represented by `wantedKey`: it changes exactly when the set of rooms changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [socket, status, orgId, wantedKey, qc]);

  // ------------------------------------------------------ Typing: expire notes
  useEffect(() => {
    const timer = setInterval(() => setTyping((s) => pruneTyping(s, Date.now())), 1000);
    return () => clearInterval(timer);
  }, []);

  const lastSent = useRef(new Map<string, number>());
  const sendTyping = useCallback(
    (channelId: string) => {
      if (!socket || status !== 'live') return;
      const now = Date.now();
      if (now - (lastSent.current.get(channelId) ?? 0) < TYPING_MIN_INTERVAL_MS) return;
      lastSent.current.set(channelId, now);
      socket.emit(RT_CHAT_TYPING, { channelId });
    },
    [socket, status],
  );

  const value = useMemo<ChatLiveValue>(
    () => ({ online, typing, sendTyping }),
    [online, typing, sendTyping],
  );
  return <ChatLiveContext.Provider value={value}>{children}</ChatLiveContext.Provider>;
}
