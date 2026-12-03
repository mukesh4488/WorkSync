import type { ChannelDto, ChatMessageEvent, MessageDto, MessagePage } from '@worksync/shared';
import { describe, expect, it } from 'vitest';
import {
  activeMentionQuery,
  applyChannelEvent,
  applyMessageEvent,
  clearTyping,
  describeRows,
  filterCandidates,
  flattenMessages,
  insertMention,
  mentionsIn,
  noteTyping,
  pruneTyping,
  sortConversations,
  splitMentions,
  totalUnread,
  typingLabel,
  typingNames,
  type MessagesData,
} from './chat-logic';

const author = (id: string) => ({
  id,
  name: id.toUpperCase(),
  email: `${id}@x.io`,
  avatarUrl: null,
});
let counter = 0;
const msg = (over: Partial<MessageDto> = {}): MessageDto => {
  counter += 1;
  return {
    id: over.id ?? `m${counter}`,
    channelId: 'c1',
    parentId: null,
    author: author('ann'),
    body: 'hello',
    deleted: false,
    mentions: [],
    editedAt: null,
    createdAt: new Date(2026, 0, 5, 10, counter).toISOString(),
    replyCount: 0,
    lastReplyAt: null,
    ...over,
  };
};
const page = (messages: MessageDto[], nextCursor: string | null = null): MessagePage => ({
  messages,
  nextCursor,
});
const data = (...pages: MessagePage[]): MessagesData => ({
  pages,
  pageParams: pages.map(() => undefined),
});
const created = (message: MessageDto): ChatMessageEvent => ({ type: 'created', message });

describe('flattenMessages', () => {
  it('puts older pages before newer ones, each oldest first', () => {
    const d = data(
      page([msg({ id: 'c' }), msg({ id: 'd' })], 'c'),
      page([msg({ id: 'a' }), msg({ id: 'b' })]),
    );
    expect(flattenMessages(d).map((m) => m.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(flattenMessages(undefined)).toEqual([]);
  });
});

describe('describeRows', () => {
  const at = (id: string, who: string, minute: number, day = 5) =>
    msg({ id, author: author(who), createdAt: new Date(2026, 0, day, 10, minute).toISOString() });

  it('shows the name only when the speaker changes or after a pause', () => {
    const rows = describeRows([
      at('1', 'ann', 0),
      at('2', 'ann', 1),
      at('3', 'bob', 2),
      at('4', 'bob', 30),
    ]);
    expect(rows.map((r) => r.showHeader)).toEqual([true, false, true, true]);
  });
  it('starts a new day with a divider and a name', () => {
    const rows = describeRows([at('1', 'ann', 0, 5), at('2', 'ann', 1, 6)]);
    expect(rows.map((r) => [r.dayStart, r.showHeader])).toEqual([
      [true, true],
      [true, true],
    ]);
  });
});

describe('applyMessageEvent (main list)', () => {
  const base = () => data(page([msg({ id: 'a' }), msg({ id: 'b', replyCount: 1 })]));

  it('appends a new message to the newest page, once', () => {
    const fresh = msg({ id: 'new' });
    const once = applyMessageEvent(base(), created(fresh), null)!;
    expect(flattenMessages(once).map((m) => m.id)).toEqual(['a', 'b', 'new']);
    const twice = applyMessageEvent(once, created(fresh), null)!;
    expect(flattenMessages(twice)).toHaveLength(3); // a repeat replaces, never duplicates
  });

  it('replaces an edited message and ignores edits of messages that are not loaded', () => {
    const edited = msg({ id: 'a', body: 'edited', editedAt: new Date().toISOString() });
    const d = applyMessageEvent(base(), { type: 'updated', message: edited }, null)!;
    expect(flattenMessages(d)[0]!.body).toBe('edited');
    const unknown = base();
    expect(applyMessageEvent(unknown, { type: 'updated', message: msg({ id: 'zzz' }) }, null)).toBe(
      unknown,
    );
  });

  it('turns a deleted message into an empty tombstone', () => {
    const d = applyMessageEvent(
      data(page([msg({ id: 'a', body: 'secret', mentions: ['x'] })])),
      { type: 'deleted', channelId: 'c1', messageId: 'a', parentId: null },
      null,
    )!;
    expect(flattenMessages(d)[0]).toMatchObject({ body: '', deleted: true, mentions: [] });
  });

  it('counts replies under their parent instead of listing them', () => {
    const reply = msg({ id: 'r', parentId: 'b' });
    const d = applyMessageEvent(base(), created(reply), null)!;
    expect(flattenMessages(d).map((m) => m.id)).toEqual(['a', 'b']);
    expect(flattenMessages(d)[1]).toMatchObject({ replyCount: 2, lastReplyAt: reply.createdAt });
    const after = applyMessageEvent(
      d,
      { type: 'deleted', channelId: 'c1', messageId: 'r', parentId: 'b' },
      null,
    )!;
    expect(flattenMessages(after)[1]!.replyCount).toBe(1);
  });

  it('never goes below zero replies', () => {
    const d = applyMessageEvent(
      data(page([msg({ id: 'b', replyCount: 0 })])),
      { type: 'deleted', channelId: 'c1', messageId: 'r', parentId: 'b' },
      null,
    )!;
    expect(flattenMessages(d)[0]!.replyCount).toBe(0);
  });

  it('returns the same object when nothing changed, and tolerates an unloaded list', () => {
    const d = base();
    expect(
      applyMessageEvent(
        d,
        { type: 'deleted', channelId: 'c1', messageId: 'nope', parentId: null },
        null,
      ),
    ).toBe(d);
    expect(applyMessageEvent(undefined, created(msg()), null)).toBeUndefined();
  });
});

describe('applyMessageEvent (a thread)', () => {
  const thread = () => data(page([msg({ id: 'r1', parentId: 'p' })]));

  it('adds replies of this thread only', () => {
    const d = applyMessageEvent(thread(), created(msg({ id: 'r2', parentId: 'p' })), 'p')!;
    expect(flattenMessages(d).map((m) => m.id)).toEqual(['r1', 'r2']);
    const t = thread();
    expect(applyMessageEvent(t, created(msg({ id: 'x', parentId: 'other' })), 'p')).toBe(t);
    expect(applyMessageEvent(t, created(msg({ id: 'y', parentId: null })), 'p')).toBe(t);
  });

  it('tombstones a deleted reply', () => {
    const d = applyMessageEvent(
      thread(),
      { type: 'deleted', channelId: 'c1', messageId: 'r1', parentId: 'p' },
      'p',
    )!;
    expect(flattenMessages(d)[0]!.deleted).toBe(true);
  });
});

describe('applyChannelEvent', () => {
  const channel = (id: string, unread = 0): ChannelDto => ({
    id,
    type: 'PUBLIC',
    name: id,
    description: null,
    workspaceId: 'w',
    directUser: null,
    isMember: true,
    role: 'MEMBER',
    memberCount: 2,
    unreadCount: unread,
    lastMessageAt: null,
    canPost: true,
    canManage: false,
    createdAt: new Date(2026, 0, 1).toISOString(),
  });

  it('adds an unread for a message by someone else in a channel you are not viewing', () => {
    const list = [channel('c1'), channel('c2', 3)];
    const m = msg({ channelId: 'c2', author: author('bob') });
    const next = applyChannelEvent(list, created(m), 'ann', 'c1')!;
    expect(next[1]).toMatchObject({ unreadCount: 4, lastMessageAt: m.createdAt });
    expect(next[0]).toBe(list[0]);
  });
  it('does not count your own messages or the channel you are reading', () => {
    const list = [channel('c1'), channel('c2')];
    expect(
      applyChannelEvent(
        list,
        created(msg({ channelId: 'c2', author: author('ann') })),
        'ann',
        'c1',
      )![1]!.unreadCount,
    ).toBe(0);
    expect(
      applyChannelEvent(
        list,
        created(msg({ channelId: 'c1', author: author('bob') })),
        'ann',
        'c1',
      )![0]!.unreadCount,
    ).toBe(0);
  });
  it('ignores edits, deletes and unknown channels', () => {
    const list = [channel('c1')];
    expect(applyChannelEvent(list, { type: 'updated', message: msg() }, 'ann', null)).toBe(list);
    expect(applyChannelEvent(list, created(msg({ channelId: 'zzz' })), 'ann', null)).toBe(list);
    expect(applyChannelEvent(undefined, created(msg()), 'ann', null)).toBeUndefined();
  });
  it('totals the unread numbers', () => {
    expect(totalUnread([channel('a', 2), channel('b', 5)])).toBe(7);
    expect(totalUnread(undefined)).toBe(0);
  });
});

describe('typing notes', () => {
  const ev = (userId: string, name: string) => ({ channelId: 'c1', userId, name });

  it('shows who is typing until the note expires', () => {
    let s = noteTyping({}, ev('u1', 'Ann'), 1000);
    expect(typingNames(s, 'c1', 1000)).toEqual(['Ann']);
    expect(typingNames(s, 'c1', 5999)).toEqual(['Ann']);
    expect(typingNames(s, 'c1', 6000)).toEqual([]);
    s = pruneTyping(s, 6000);
    expect(s).toEqual({});
  });
  it('keeps a note alive when the person keeps typing', () => {
    let s = noteTyping({}, ev('u1', 'Ann'), 1000);
    s = noteTyping(s, ev('u1', 'Ann'), 4000);
    expect(typingNames(s, 'c1', 8000)).toEqual(['Ann']);
  });
  it('drops the note when their message arrives, and prune is stable when nothing expired', () => {
    const s = noteTyping(noteTyping({}, ev('u1', 'Ann'), 0), ev('u2', 'Bob'), 0);
    expect(typingNames(clearTyping(s, 'c1', 'u1'), 'c1', 1)).toEqual(['Bob']);
    expect(clearTyping(s, 'c1', 'nobody')).toBe(s);
    expect(pruneTyping(s, 1)).toBe(s);
  });
  it('phrases the label for one, two and many people', () => {
    expect(typingLabel([])).toBeNull();
    expect(typingLabel(['Ann'])).toBe('Ann is typing…');
    expect(typingLabel(['Ann', 'Bob'])).toBe('Ann and Bob are typing…');
    expect(typingLabel(['Ann', 'Bob', 'Cy'])).toBe('Ann, Bob and 1 other are typing…');
    expect(typingLabel(['Ann', 'Bob', 'Cy', 'Di'])).toBe('Ann, Bob and 2 others are typing…');
  });
});

describe('mentions', () => {
  it('finds the @name being typed at the caret', () => {
    expect(activeMentionQuery('hi @an', 6)).toEqual({ query: 'an', start: 3 });
    expect(activeMentionQuery('@', 1)).toEqual({ query: '', start: 0 });
    expect(activeMentionQuery('mail me at a@b.com', 18)).toBeNull(); // an @ inside a word is not a mention
    expect(activeMentionQuery('hi @ann ', 8)).toBeNull(); // already finished
  });
  it('inserts the chosen name and moves the caret after it', () => {
    expect(insertMention('hi @an', 6, 3, 'Ann Lee')).toEqual({ text: 'hi @Ann Lee ', caret: 12 });
    expect(insertMention('hi @an there', 6, 3, 'Ann')).toEqual({
      text: 'hi @Ann  there',
      caret: 8,
    });
  });
  it('keeps only picked people whose @name is still in the text', () => {
    const picked = [
      { id: 'u1', name: 'Ann Lee' },
      { id: 'u2', name: 'Bob' },
    ];
    expect(mentionsIn('hey @Ann Lee and @Bob!', picked).sort()).toEqual(['u1', 'u2']);
    expect(mentionsIn('hey @Ann Lee', picked)).toEqual(['u1']);
    expect(mentionsIn('hey @Bobby', picked)).toEqual([]); // a longer word is not Bob
    expect(mentionsIn('removed them', picked)).toEqual([]);
  });
  it('matches names literally, never as patterns', () => {
    const person = [{ id: 'u', name: 'A.B (x)' }];
    expect(mentionsIn('hi @A.B (x) there', person)).toEqual(['u']);
    expect(mentionsIn('hi @AxB (x) there', person)).toEqual([]); // "." is not a wildcard
    expect(() => mentionsIn('x', [{ id: 'u', name: '(((' }])).not.toThrow();
    expect(() => splitMentions('x @(((', ['((('])).not.toThrow();
  });
  it('filters and ranks suggestions', () => {
    const c = [
      { id: '1', name: 'Mia' },
      { id: '2', name: 'Amia' },
      { id: '3', name: 'Bob' },
    ];
    expect(filterCandidates(c, 'mi').map((x) => x.name)).toEqual(['Mia', 'Amia']);
    expect(filterCandidates(c, '').map((x) => x.name)).toEqual(['Amia', 'Bob', 'Mia']);
    expect(filterCandidates(c, 'zz')).toEqual([]);
  });
  it('splits text so mentions can be highlighted, never interpreting markup', () => {
    expect(splitMentions('hi @Ann, see <b>this</b>', ['Ann'])).toEqual([
      { text: 'hi ', mention: false },
      { text: '@Ann', mention: true },
      { text: ', see <b>this</b>', mention: false },
    ]);
    expect(splitMentions('no mentions', [])).toEqual([{ text: 'no mentions', mention: false }]);
    // A mention must end at a space or punctuation: "@Bob@Bob" is not one.
    expect(splitMentions('@Bob@Bob', ['Bob'])).toEqual([{ text: '@Bob@Bob', mention: false }]);
  });
});

describe('sortConversations', () => {
  it('lists direct messages by latest activity', () => {
    const mk = (id: string, type: ChannelDto['type'], last: string | null): ChannelDto => ({
      id,
      type,
      name: type === 'DIRECT' ? null : id,
      description: null,
      workspaceId: null,
      directUser: null,
      isMember: true,
      role: 'MEMBER',
      memberCount: 2,
      unreadCount: 0,
      lastMessageAt: last,
      canPost: true,
      canManage: false,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const out = sortConversations([
      mk('d1', 'DIRECT', '2026-01-02T00:00:00.000Z'),
      mk('g', 'PUBLIC', null),
      mk('d2', 'DIRECT', '2026-01-03T00:00:00.000Z'),
      mk('d3', 'DIRECT', null),
    ]);
    expect(out.channels.map((c) => c.id)).toEqual(['g']);
    expect(out.directs.map((c) => c.id)).toEqual(['d2', 'd1', 'd3']);
  });
});
