import { render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { channel, message } from './fixtures';
import { MessageItem } from './message-item';

function show(ui: Partial<Parameters<typeof MessageItem>[0]>): ReactElement {
  return (
    <MessageItem
      message={message()}
      showHeader
      channel={channel()}
      meId="u1"
      canModeratePublic={false}
      mentionNames={[]}
      saving={false}
      onEdit={vi.fn()}
      onDelete={vi.fn()}
      {...ui}
    />
  );
}
const has = (name: RegExp) => screen.queryByRole('button', { name }) !== null;

describe('MessageItem buttons', () => {
  it('the author may edit and delete', () => {
    render(show({}));
    expect(has(/edit/i)).toBe(true);
    expect(has(/delete/i)).toBe(true);
  });

  it('someone else may not edit; a plain member may not delete', () => {
    render(show({ meId: 'u2' }));
    expect(has(/edit/i)).toBe(false);
    expect(has(/delete/i)).toBe(false);
  });

  it('an admin may delete in a public channel but never edit', () => {
    render(show({ meId: 'u2', canModeratePublic: true }));
    expect(has(/edit/i)).toBe(false);
    expect(has(/delete/i)).toBe(true);
  });

  it('an admin gets no delete button in a private channel they own nothing in', () => {
    render(
      show({
        meId: 'u2',
        canModeratePublic: true,
        channel: channel({ type: 'PRIVATE', isMember: false, canPost: false, role: null }),
      }),
    );
    expect(has(/delete/i)).toBe(false);
  });

  it('the private channel owner may delete others’ messages', () => {
    render(show({ meId: 'u2', channel: channel({ type: 'PRIVATE', role: 'OWNER' }) }));
    expect(has(/delete/i)).toBe(true);
  });

  it('a deleted message shows a notice and no body or buttons', () => {
    render(show({ message: message({ deleted: true, body: '' }) }));
    expect(screen.getByText(/deleted/i)).toBeTruthy();
    expect(has(/edit/i)).toBe(false);
    expect(has(/delete/i)).toBe(false);
  });

  it('renders HTML in a message as plain text', () => {
    const { container } = render(
      show({ message: message({ body: '<img src=x onerror=alert(1)>' }) }),
    );
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
  });
});
