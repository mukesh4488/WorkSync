import Collaboration from '@tiptap/extension-collaboration';
import CollaborationCaret from '@tiptap/extension-collaboration-caret';
import { EditorContent, useEditor, useEditorState, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { DOCUMENT_FRAGMENT } from '@worksync/shared';
import {
  Bold,
  Code,
  Heading1,
  Heading2,
  Heading3,
  Italic,
  List,
  ListOrdered,
  Quote,
  Redo2,
  Strikethrough,
  Undo2,
} from 'lucide-react';
import { useEffect, type ComponentType } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { CollabSession } from './collab-session';
import './document-editor.css';

const COLORS = [
  '#2563eb',
  '#db2777',
  '#16a34a',
  '#d97706',
  '#7c3aed',
  '#0891b2',
  '#dc2626',
  '#4d7c0f',
];

/** The same person always gets the same cursor colour. */
export function colorFor(userId: string): string {
  let hash = 0;
  for (const char of userId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return COLORS[hash % COLORS.length]!;
}

interface ToolbarAction {
  label: string;
  icon: ComponentType<{ className?: string }>;
  run: (editor: Editor) => void;
  active?: (editor: Editor) => boolean;
}

const ACTIONS: (ToolbarAction | 'separator')[] = [
  { label: 'Undo', icon: Undo2, run: (e) => e.chain().focus().undo().run() },
  { label: 'Redo', icon: Redo2, run: (e) => e.chain().focus().redo().run() },
  'separator',
  {
    label: 'Heading 1',
    icon: Heading1,
    run: (e) => e.chain().focus().toggleHeading({ level: 1 }).run(),
    active: (e) => e.isActive('heading', { level: 1 }),
  },
  {
    label: 'Heading 2',
    icon: Heading2,
    run: (e) => e.chain().focus().toggleHeading({ level: 2 }).run(),
    active: (e) => e.isActive('heading', { level: 2 }),
  },
  {
    label: 'Heading 3',
    icon: Heading3,
    run: (e) => e.chain().focus().toggleHeading({ level: 3 }).run(),
    active: (e) => e.isActive('heading', { level: 3 }),
  },
  'separator',
  {
    label: 'Bold',
    icon: Bold,
    run: (e) => e.chain().focus().toggleBold().run(),
    active: (e) => e.isActive('bold'),
  },
  {
    label: 'Italic',
    icon: Italic,
    run: (e) => e.chain().focus().toggleItalic().run(),
    active: (e) => e.isActive('italic'),
  },
  {
    label: 'Strikethrough',
    icon: Strikethrough,
    run: (e) => e.chain().focus().toggleStrike().run(),
    active: (e) => e.isActive('strike'),
  },
  {
    label: 'Inline code',
    icon: Code,
    run: (e) => e.chain().focus().toggleCode().run(),
    active: (e) => e.isActive('code'),
  },
  'separator',
  {
    label: 'Bulleted list',
    icon: List,
    run: (e) => e.chain().focus().toggleBulletList().run(),
    active: (e) => e.isActive('bulletList'),
  },
  {
    label: 'Numbered list',
    icon: ListOrdered,
    run: (e) => e.chain().focus().toggleOrderedList().run(),
    active: (e) => e.isActive('orderedList'),
  },
  {
    label: 'Quote',
    icon: Quote,
    run: (e) => e.chain().focus().toggleBlockquote().run(),
    active: (e) => e.isActive('blockquote'),
  },
];

function Toolbar({ editor }: { editor: Editor }) {
  // Re-draw the buttons when the selection changes, so "pressed" states stay right.
  const pressed = useEditorState({
    editor,
    selector: ({ editor: e }) =>
      ACTIONS.map((a) => (a === 'separator' ? false : (a.active?.(e) ?? false))),
  });
  return (
    <div
      role="toolbar"
      aria-label="Formatting"
      className="bg-muted/40 flex flex-wrap items-center gap-0.5 border-b px-2 py-1.5"
    >
      {ACTIONS.map((action, i) =>
        action === 'separator' ? (
          <span key={`sep-${i}`} aria-hidden className="bg-border mx-1 h-5 w-px" />
        ) : (
          <Button
            key={action.label}
            type="button"
            variant="ghost"
            size="icon"
            className={cn('size-8', pressed[i] && 'bg-accent')}
            aria-label={action.label}
            aria-pressed={action.active ? pressed[i] : undefined}
            onMouseDown={(e) => e.preventDefault()} // keep the text selection while clicking
            onClick={() => action.run(editor)}
          >
            <action.icon className="size-4" />
          </Button>
        ),
      )}
    </div>
  );
}

/**
 * The rich-text editor. Its content lives in the shared Yjs document of the session, so every
 * change is merged with everyone else's. When `editable` is false (Viewer, archived project) the
 * content can be read and selected but not changed.
 */
export function DocumentEditor({
  session,
  editable,
  user,
}: {
  session: CollabSession;
  editable: boolean;
  user: { id: string; name: string };
}) {
  const editor = useEditor(
    {
      extensions: [
        StarterKit.configure({ undoRedo: false }), // undo/redo come from the collaboration extension
        Collaboration.configure({ document: session.ydoc, field: DOCUMENT_FRAGMENT }),
        CollaborationCaret.configure({
          provider: session.provider,
          // The server replaces the name with the real one, so this cannot be used to pose as someone.
          user: { name: user.name, color: colorFor(user.id) },
        }),
      ],
      editable,
      editorProps: {
        attributes: {
          class: 'document-editor',
          role: 'textbox',
          'aria-multiline': 'true',
          'aria-label': 'Document content',
        },
      },
    },
    [session],
  );

  useEffect(() => {
    if (editor && editor.isEditable !== editable) editor.setEditable(editable);
  }, [editor, editable]);

  if (!editor) return null;
  return (
    <div className="bg-card overflow-hidden rounded-xl border">
      {editable && <Toolbar editor={editor} />}
      <EditorContent editor={editor} />
    </div>
  );
}
