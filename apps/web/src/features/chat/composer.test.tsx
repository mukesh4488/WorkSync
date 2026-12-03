import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Composer } from './composer';

const people = [
  { id: 'u1', name: 'Ann Lee' },
  { id: 'u2', name: 'Bob Ray' },
];

function setup(onSend = vi.fn().mockResolvedValue(true)) {
  const onTyping = vi.fn();
  render(
    <Composer
      label="Message general"
      placeholder="Message #general"
      candidates={people}
      pending={false}
      onTyping={onTyping}
      onSend={onSend}
    />,
  );
  return { onSend, onTyping, box: screen.getByRole('textbox') as HTMLTextAreaElement };
}

describe('Composer', () => {
  it('Enter sends the trimmed text and clears the box', async () => {
    const { onSend, box } = setup();
    fireEvent.change(box, { target: { value: '  hi there  ', selectionStart: 12 } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('hi there', []));
    await waitFor(() => expect(box.value).toBe(''));
  });

  it('Shift+Enter does not send', () => {
    const { onSend, box } = setup();
    fireEvent.change(box, { target: { value: 'line' } });
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('never sends an empty message', () => {
    const { onSend, box } = setup();
    fireEvent.change(box, { target: { value: '   ' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
  });

  it('keeps the text when sending fails', async () => {
    const { box } = setup(vi.fn().mockResolvedValue(false));
    fireEvent.change(box, { target: { value: 'keep me' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await new Promise((r) => setTimeout(r, 20));
    expect(box.value).toBe('keep me');
  });

  it('tells the caller about typing', () => {
    const { onTyping, box } = setup();
    fireEvent.change(box, { target: { value: 'a' } });
    expect(onTyping).toHaveBeenCalled();
  });

  it('suggests only listed people after @ and sends their id as a mention', async () => {
    const { onSend, box } = setup();
    fireEvent.change(box, { target: { value: '@an', selectionStart: 3 } });
    expect(screen.getByText('Ann Lee')).toBeTruthy();
    expect(screen.queryByText('Bob Ray')).toBeNull();
    fireEvent.mouseDown(screen.getByText('Ann Lee')); // picks the suggestion
    await waitFor(() => expect(box.value).toContain('@Ann Lee'));
    fireEvent.click(screen.getByRole('button', { name: /send/i }));
    await waitFor(() => expect(onSend).toHaveBeenCalled());
    expect(onSend.mock.calls[0]![1]).toEqual(['u1']);
  });
});
