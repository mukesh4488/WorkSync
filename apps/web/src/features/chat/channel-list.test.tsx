import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { ChannelList } from './channel-list';
import { channel } from './fixtures';

const noop = vi.fn();
function show(channels: ReturnType<typeof channel>[], canCreate = true) {
  render(
    <MemoryRouter>
      <ChannelList
        channels={channels}
        loading={false}
        activeId="c1"
        basePath="/o/acme"
        onlineIds={new Set(['u9'])}
        canCreate={canCreate}
        onNewChannel={noop}
        onNewDirect={noop}
        onBrowse={noop}
      />
    </MemoryRouter>,
  );
}

describe('ChannelList', () => {
  it('splits channels from direct messages and shows unread numbers', () => {
    show([
      channel({ unreadCount: 3 }),
      channel({
        id: 'd1',
        type: 'DIRECT',
        name: null,
        directUser: { id: 'u9', name: 'Zed', avatarUrl: null, email: 'zed@example.com' },
      }),
    ]);
    expect(screen.getByLabelText('3 unread')).toBeTruthy();
    expect(screen.getByRole('link', { name: /general/ }).getAttribute('href')).toBe(
      '/o/acme/messages/c1',
    );
    expect(screen.getByRole('link', { name: /Zed/ })).toBeTruthy();
  });

  it('hides the create buttons from people who cannot write', () => {
    show([channel()], false);
    expect(screen.queryByRole('button', { name: 'New channel' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New message' })).toBeNull();
  });

  it('caps huge unread numbers', () => {
    show([channel({ unreadCount: 500 })]);
    expect(screen.getByText('99+')).toBeTruthy();
  });
});
