import { describe, expect, it } from 'vitest';
import { syncDraft } from './draft-sync';

describe('syncDraft', () => {
  it('keeps the draft when nothing changed on the server', () => {
    expect(syncDraft('typing…', 'old', 'old')).toEqual({ draft: 'typing…', conflict: false });
  });
  it('follows the server when the draft is untouched', () => {
    expect(syncDraft('old', 'old', 'new')).toEqual({ draft: 'new', conflict: false });
  });
  it('never overwrites a draft being edited, and reports the conflict', () => {
    expect(syncDraft('my half-written text', 'old', 'new')).toEqual({
      draft: 'my half-written text',
      conflict: true,
    });
  });
  it('treats an empty untouched draft like any other', () => {
    expect(syncDraft('', '', 'hello')).toEqual({ draft: 'hello', conflict: false });
  });
});
