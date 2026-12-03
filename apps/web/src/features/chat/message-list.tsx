import type { ChannelDto, MessageDto } from '@worksync/shared';
import { Loader2 } from 'lucide-react';
import { Fragment, useLayoutEffect, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { dayLabel, describeRows } from './chat-logic';
import { MessageItem } from './message-item';

const NEAR_BOTTOM_PX = 120;

/**
 * Messages, oldest first. Stays at the bottom while new messages arrive (unless you scrolled up to
 * read), keeps your place when earlier messages are loaded above, and offers "Load earlier".
 */
export function MessageList({
  messages,
  channel,
  meId,
  canModeratePublic,
  names,
  onlineIds,
  loading,
  hasEarlier,
  loadingEarlier,
  saving,
  emptyText,
  onLoadEarlier,
  onOpenThread,
  onEdit,
  onDelete,
}: {
  messages: MessageDto[];
  channel: ChannelDto;
  meId: string;
  canModeratePublic: boolean;
  /** user id -> name, for highlighting mentions. */
  names: ReadonlyMap<string, string>;
  onlineIds: ReadonlySet<string>;
  loading: boolean;
  hasEarlier: boolean;
  loadingEarlier: boolean;
  saving: boolean;
  emptyText: string;
  onLoadEarlier: () => void;
  onOpenThread?: (message: MessageDto) => void;
  onEdit: (message: MessageDto, body: string) => Promise<boolean>;
  onDelete: (message: MessageDto) => Promise<void>;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const previous = useRef<{ firstId: string | undefined; height: number; count: number }>({
    firstId: undefined,
    height: 0,
    count: 0,
  });

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const prev = previous.current;
    const firstId = messages[0]?.id;
    if (prev.firstId && firstId !== prev.firstId && messages.length > prev.count) {
      // Earlier messages were added on top: keep what was on screen where it was.
      el.scrollTop += el.scrollHeight - prev.height;
    } else if (stickToBottom.current) {
      el.scrollTop = el.scrollHeight;
    }
    previous.current = { firstId, height: el.scrollHeight, count: messages.length };
  }, [messages]);

  const rows = describeRows(messages);

  return (
    <div
      ref={scroller}
      className="flex-1 overflow-y-auto px-2 py-3"
      onScroll={(e) => {
        const el = e.currentTarget;
        stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
      }}
    >
      {loading ? (
        <div className="space-y-4 px-2" aria-label="Loading messages">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-10 w-3/4" />
          ))}
        </div>
      ) : (
        <>
          {hasEarlier && (
            <div className="mb-2 flex justify-center">
              <Button variant="outline" size="sm" onClick={onLoadEarlier} disabled={loadingEarlier}>
                {loadingEarlier && <Loader2 className="animate-spin" aria-hidden />}
                Load earlier messages
              </Button>
            </div>
          )}
          {messages.length === 0 ? (
            <p className="text-muted-foreground px-2 py-8 text-center text-sm">{emptyText}</p>
          ) : (
            <ul aria-label="Messages">
              {rows.map(({ message, showHeader, dayStart }) => (
                <Fragment key={message.id}>
                  {dayStart && (
                    <li
                      role="separator"
                      className="text-muted-foreground my-3 flex items-center gap-3 text-xs"
                    >
                      <span className="bg-border h-px flex-1" />
                      {dayLabel(message.createdAt)}
                      <span className="bg-border h-px flex-1" />
                    </li>
                  )}
                  <MessageItem
                    message={message}
                    showHeader={showHeader}
                    channel={channel}
                    meId={meId}
                    canModeratePublic={canModeratePublic}
                    mentionNames={message.mentions
                      .map((id) => names.get(id))
                      .filter((n): n is string => !!n)}
                    online={onlineIds.has(message.author.id)}
                    saving={saving}
                    onOpenThread={onOpenThread}
                    onEdit={onEdit}
                    onDelete={onDelete}
                  />
                </Fragment>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
