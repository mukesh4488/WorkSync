import type { InfiniteData } from '@tanstack/react-query';
import {
  TYPING_VISIBLE_MS,
  type ChannelDto,
  type ChatMessageEvent,
  type ChatTypingEvent,
  type MessageDto,
  type MessagePage,
} from '@worksync/shared';

/**
 * The thinking behind the chat screens, with no React in it so it is easy to test.
 * Pages are kept the way the server sends them: pages[0] is the NEWEST page, later pages are
 * older; inside every page messages are oldest first.
 */
export type MessagesData = InfiniteData<MessagePage, unknown>;

// ------------------------------------------------------------ Showing history

/** All loaded messages, oldest first. */
export function flattenMessages(data: MessagesData | undefined): MessageDto[] {
  if (!data) return [];
  const out: MessageDto[] = [];
  for (let i = data.pages.length - 1; i >= 0; i--) out.push(...data.pages[i]!.messages);
  return out;
}

export interface MessageRowInfo {
  message: MessageDto;
  /** Show the author's name and time (a new speaker, or a long pause). */
  showHeader: boolean;
  /** A new calendar day starts here. */
  dayStart: boolean;
}

const SAME_SPEAKER_WINDOW_MS = 5 * 60 * 1000;
const dayKey = (iso: string) => new Date(iso).toDateString();

/** Decides which messages get a name line and where the day dividers go. */
export function describeRows(messages: MessageDto[]): MessageRowInfo[] {
  return messages.map((message, i) => {
    const previous = messages[i - 1];
    const dayStart = !previous || dayKey(previous.createdAt) !== dayKey(message.createdAt);
    const showHeader =
      dayStart ||
      previous!.author.id !== message.author.id ||
      new Date(message.createdAt).getTime() - new Date(previous!.createdAt).getTime() >
        SAME_SPEAKER_WINDOW_MS ||
      previous!.deleted !== message.deleted;
    return { message, showHeader, dayStart };
  });
}

export function dayLabel(iso: string, now = new Date()): string {
  const date = new Date(iso);
  if (date.toDateString() === now.toDateString()) return 'Today';
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return date.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
}

// ------------------------------------------------------- Live changes to history

function mapAll(data: MessagesData, change: (m: MessageDto) => MessageDto): MessagesData {
  let touched = false;
  const pages = data.pages.map((page) => {
    let pageTouched = false;
    const messages = page.messages.map((m) => {
      const next = change(m);
      if (next !== m) pageTouched = true;
      return next;
    });
    if (!pageTouched) return page;
    touched = true;
    return { ...page, messages };
  });
  return touched ? { ...data, pages } : data;
}

const hasMessage = (data: MessagesData, id: string) =>
  data.pages.some((p) => p.messages.some((m) => m.id === id));

/**
 * Applies one live event to a loaded list. `scopeParentId` says which list this is: null = the
 * channel's main list (top-level messages), or a message id = that message's thread.
 * Returns the same object when nothing changes (so React does no work).
 */
export function applyMessageEvent(
  data: MessagesData | undefined,
  event: ChatMessageEvent,
  scopeParentId: string | null,
): MessagesData | undefined {
  if (!data || data.pages.length === 0) return data;

  if (event.type === 'deleted') {
    if (event.parentId === scopeParentId) {
      return mapAll(data, (m) =>
        m.id === event.messageId && !m.deleted
          ? { ...m, body: '', deleted: true, mentions: [] }
          : m,
      );
    }
    // A reply vanished: the main list shows one reply fewer under its parent.
    if (scopeParentId === null && event.parentId !== null) {
      return mapAll(data, (m) =>
        m.id === event.parentId ? { ...m, replyCount: Math.max(0, m.replyCount - 1) } : m,
      );
    }
    return data;
  }

  const message = event.message;
  if (message.parentId === scopeParentId) {
    if (hasMessage(data, message.id)) {
      return mapAll(data, (m) => (m.id === message.id ? message : m));
    }
    if (event.type === 'updated') return data; // an older message that is not loaded: nothing to patch
    const [newest, ...older] = data.pages;
    return { ...data, pages: [{ ...newest!, messages: [...newest!.messages, message] }, ...older] };
  }
  if (scopeParentId === null && message.parentId !== null && event.type === 'created') {
    return mapAll(data, (m) =>
      m.id === message.parentId
        ? { ...m, replyCount: m.replyCount + 1, lastReplyAt: message.createdAt }
        : m,
    );
  }
  return data;
}

/**
 * Keeps the channel list's "last message" and unread badge current without refetching. A message
 * by someone else in a channel you are not looking at adds one unread.
 */
export function applyChannelEvent(
  channels: ChannelDto[] | undefined,
  event: ChatMessageEvent,
  me: string,
  activeChannelId: string | null,
): ChannelDto[] | undefined {
  if (!channels || event.type !== 'created') return channels;
  const { message } = event;
  const index = channels.findIndex((c) => c.id === message.channelId);
  if (index < 0) return channels;
  const channel = channels[index]!;
  const unread =
    message.author.id !== me && message.channelId !== activeChannelId && !message.deleted ? 1 : 0;
  const next = [...channels];
  next[index] = {
    ...channel,
    lastMessageAt: message.createdAt,
    unreadCount: channel.unreadCount + unread,
  };
  return next;
}

// ----------------------------------------------------------------- Typing notes

/** channel id -> user id -> who is typing and until when the note stays */
export type TypingState = Record<string, Record<string, { name: string; until: number }>>;

export function noteTyping(
  state: TypingState,
  event: ChatTypingEvent,
  now: number,
  visibleMs = TYPING_VISIBLE_MS,
): TypingState {
  return {
    ...state,
    [event.channelId]: {
      ...state[event.channelId],
      [event.userId]: { name: event.name, until: now + visibleMs },
    },
  };
}

/** Their message arrived, so they are no longer "typing". */
export function clearTyping(state: TypingState, channelId: string, userId: string): TypingState {
  const channel = state[channelId];
  if (!channel?.[userId]) return state;
  const { [userId]: _gone, ...rest } = channel;
  void _gone;
  return { ...state, [channelId]: rest };
}

/** Drops expired notes. Returns the same object when nothing expired. */
export function pruneTyping(state: TypingState, now: number): TypingState {
  let changed = false;
  const next: TypingState = {};
  for (const [channelId, users] of Object.entries(state)) {
    const kept = Object.fromEntries(Object.entries(users).filter(([, v]) => v.until > now));
    if (Object.keys(kept).length !== Object.keys(users).length) changed = true;
    if (Object.keys(kept).length > 0) next[channelId] = kept;
    else if (Object.keys(users).length > 0) changed = true;
  }
  return changed ? next : state;
}

export function typingNames(state: TypingState, channelId: string, now: number): string[] {
  return Object.values(state[channelId] ?? {})
    .filter((v) => v.until > now)
    .map((v) => v.name)
    .sort((a, b) => a.localeCompare(b));
}

export function typingLabel(names: string[]): string | null {
  if (names.length === 0) return null;
  if (names.length === 1) return `${names[0]} is typing…`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are typing…`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} other${names.length - 2 === 1 ? '' : 's'} are typing…`;
}

// -------------------------------------------------------------------- Mentions

export interface MentionCandidate {
  id: string;
  name: string;
}

/** The "@ann" being typed right before the caret, if any (the @ must start a word). */
export function activeMentionQuery(
  text: string,
  caret: number,
): { query: string; start: number } | null {
  const before = text.slice(0, caret);
  const match = /(^|\s)@([^\s@]*)$/.exec(before);
  if (!match) return null;
  const query = match[2]!;
  return { query, start: caret - query.length - 1 };
}

export function insertMention(
  text: string,
  caret: number,
  start: number,
  name: string,
): { text: string; caret: number } {
  const inserted = `@${name} `;
  return {
    text: text.slice(0, start) + inserted + text.slice(caret),
    caret: start + inserted.length,
  };
}

/** The people picked from the list whose "@Name" is still in the finished text. */
export function mentionsIn(text: string, picked: MentionCandidate[]): string[] {
  const ids = new Set<string>();
  for (const person of picked) {
    const pattern = new RegExp(`(^|\\s)@${escapeRegex(person.name)}(?=$|[\\s.,!?;:])`);
    if (pattern.test(text)) ids.add(person.id);
  }
  return [...ids];
}

export function filterCandidates(
  candidates: MentionCandidate[],
  query: string,
  limit = 6,
): MentionCandidate[] {
  const q = query.toLowerCase();
  return candidates
    .filter((c) => c.name.toLowerCase().includes(q))
    .sort((a, b) => {
      const aStarts = a.name.toLowerCase().startsWith(q) ? 0 : 1;
      const bStarts = b.name.toLowerCase().startsWith(q) ? 0 : 1;
      return aStarts - bStarts || a.name.localeCompare(b.name);
    })
    .slice(0, limit);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface BodyPart {
  text: string;
  mention: boolean;
}

/** Splits plain message text so that "@Name" of people mentioned in it can be highlighted. */
export function splitMentions(body: string, mentionedNames: string[]): BodyPart[] {
  if (mentionedNames.length === 0 || body === '') return [{ text: body, mention: false }];
  const names = [...mentionedNames].sort((a, b) => b.length - a.length).map(escapeRegex);
  const pattern = new RegExp(`(^|\\s)(@(?:${names.join('|')}))(?=$|[\\s.,!?;:])`, 'g');
  const parts: BodyPart[] = [];
  let last = 0;
  for (const match of body.matchAll(pattern)) {
    const start = match.index + match[1]!.length;
    if (start > last) parts.push({ text: body.slice(last, start), mention: false });
    parts.push({ text: match[2]!, mention: true });
    last = start + match[2]!.length;
  }
  if (last < body.length) parts.push({ text: body.slice(last), mention: false });
  return parts.length > 0 ? parts : [{ text: body, mention: false }];
}

// ------------------------------------------------------------------ Channel list

/** Direct messages newest first; channels alphabetically (the server already sorts them). */
export function sortConversations(channels: ChannelDto[]): {
  channels: ChannelDto[];
  directs: ChannelDto[];
} {
  const named = channels.filter((c) => c.type !== 'DIRECT');
  const directs = channels
    .filter((c) => c.type === 'DIRECT')
    .sort((a, b) => (b.lastMessageAt ?? b.createdAt).localeCompare(a.lastMessageAt ?? a.createdAt));
  return { channels: named, directs };
}

export function channelTitle(channel: ChannelDto): string {
  return channel.type === 'DIRECT'
    ? (channel.directUser?.name ?? 'Direct message')
    : (channel.name ?? '');
}

export function totalUnread(channels: ChannelDto[] | undefined): number {
  return (channels ?? []).reduce((sum, c) => sum + c.unreadCount, 0);
}
