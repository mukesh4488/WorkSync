import { MESSAGE_BODY_MAX } from '@worksync/shared';
import { Loader2, SendHorizontal } from 'lucide-react';
import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import {
  activeMentionQuery,
  filterCandidates,
  insertMention,
  mentionsIn,
  type MentionCandidate,
} from './chat-logic';

const SHOW_COUNTER_AT = MESSAGE_BODY_MAX - 300;

/**
 * Where you write. Enter sends, Shift+Enter adds a line. Typing "@" suggests people who are in
 * the conversation (only they can be mentioned). The text is sent as plain text.
 */
export function Composer({
  label,
  placeholder,
  candidates,
  pending,
  autoFocus,
  onTyping,
  onSend,
}: {
  label: string;
  placeholder: string;
  /** People who can be mentioned. */
  candidates: MentionCandidate[];
  pending: boolean;
  autoFocus?: boolean;
  /** Called as the person types (the caller limits how often it tells the others). */
  onTyping?: () => void;
  /** Resolves true when the message was accepted (then the box is cleared). */
  onSend: (body: string, mentions: string[]) => Promise<boolean>;
}) {
  const [text, setText] = useState('');
  const [caret, setCaret] = useState(0);
  const [picked, setPicked] = useState<MentionCandidate[]>([]);
  const [highlight, setHighlight] = useState(0);
  const [suggestionsHidden, setSuggestionsHidden] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);

  const query = activeMentionQuery(text, caret);
  const suggestions = query && !suggestionsHidden ? filterCandidates(candidates, query.query) : [];
  const trimmed = text.trim();
  const tooLong = text.length > MESSAGE_BODY_MAX;

  function choose(person: MentionCandidate) {
    if (!query) return;
    const next = insertMention(text, caret, query.start, person.name);
    setText(next.text);
    setPicked((p) => (p.some((x) => x.id === person.id) ? p : [...p, person]));
    setHighlight(0);
    requestAnimationFrame(() => {
      box.current?.focus();
      box.current?.setSelectionRange(next.caret, next.caret);
      setCaret(next.caret);
    });
  }

  async function submit() {
    if (!trimmed || tooLong || pending) return;
    const ok = await onSend(trimmed, mentionsIn(trimmed, picked));
    if (ok) {
      setText('');
      setPicked([]);
      setCaret(0);
    }
    box.current?.focus();
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return; // an input method is still choosing characters
    if (suggestions.length > 0) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setHighlight((h) => (h + step + suggestions.length) % suggestions.length);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        choose(suggestions[Math.min(highlight, suggestions.length - 1)]!);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setSuggestionsHidden(true);
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void submit();
    }
  }

  return (
    <div className="relative">
      {suggestions.length > 0 && (
        <ul
          role="listbox"
          aria-label="People you can mention"
          className="bg-popover text-popover-foreground absolute bottom-full left-0 z-10 mb-1 w-64 overflow-hidden rounded-md border shadow-md"
        >
          {suggestions.map((person, i) => (
            <li
              key={person.id}
              role="option"
              aria-selected={i === highlight}
              className={cn(
                'cursor-pointer px-3 py-1.5 text-sm',
                i === highlight && 'bg-accent text-accent-foreground',
              )}
              onMouseDown={(e) => {
                e.preventDefault(); // keep focus in the box
                choose(person);
              }}
              onMouseEnter={() => setHighlight(i)}
            >
              {person.name}
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-end gap-2">
        <Textarea
          ref={box}
          aria-label={label}
          placeholder={placeholder}
          value={text}
          rows={1}
          autoFocus={autoFocus}
          className="max-h-40 min-h-10 resize-none"
          aria-invalid={tooLong || undefined}
          onChange={(e) => {
            setText(e.target.value);
            setCaret(e.target.selectionStart);
            setHighlight(0);
            setSuggestionsHidden(false);
            if (e.target.value.trim()) onTyping?.();
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
        />
        <Button
          type="button"
          size="icon"
          aria-label="Send message"
          disabled={!trimmed || tooLong || pending}
          onClick={() => void submit()}
        >
          {pending ? (
            <Loader2 className="animate-spin" aria-hidden />
          ) : (
            <SendHorizontal aria-hidden />
          )}
        </Button>
      </div>
      {text.length >= SHOW_COUNTER_AT && (
        <p
          className={cn(
            'mt-1 text-right text-xs',
            tooLong ? 'text-destructive' : 'text-muted-foreground',
          )}
        >
          {text.length} / {MESSAGE_BODY_MAX}
        </p>
      )}
    </div>
  );
}
