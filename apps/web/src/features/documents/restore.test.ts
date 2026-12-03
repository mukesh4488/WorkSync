import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import { base64ToBytes, restoreSnapshot } from './restore';

function paragraph(text: string): Y.XmlElement {
  const p = new Y.XmlElement('paragraph');
  p.insert(0, [new Y.XmlText(text)]);
  return p;
}
const textOf = (doc: Y.Doc) => doc.getXmlFragment('default').toString();

describe('restoreSnapshot', () => {
  it('replaces the current content with the saved version', () => {
    const old = new Y.Doc();
    old.getXmlFragment('default').push([paragraph('Version one')]);
    const snapshot = Y.encodeStateAsUpdate(old);

    const live = new Y.Doc();
    Y.applyUpdate(live, snapshot);
    live.getXmlFragment('default').push([paragraph('Added later')]);
    expect(textOf(live)).toContain('Added later');

    restoreSnapshot(live, snapshot);
    expect(textOf(live)).toContain('Version one');
    expect(textOf(live)).not.toContain('Added later');
  });

  it('is an ordinary edit that other people receive', () => {
    const old = new Y.Doc();
    old.getXmlFragment('default').push([paragraph('Old text')]);
    const snapshot = Y.encodeStateAsUpdate(old);

    const mine = new Y.Doc();
    const theirs = new Y.Doc();
    mine.getXmlFragment('default').push([paragraph('Newer text')]);
    Y.applyUpdate(theirs, Y.encodeStateAsUpdate(mine));
    mine.on('update', (update: Uint8Array) => Y.applyUpdate(theirs, update));

    restoreSnapshot(mine, snapshot);
    expect(textOf(theirs)).toBe(textOf(mine));
    expect(textOf(theirs)).toContain('Old text');
  });

  it('can restore an empty version', () => {
    const live = new Y.Doc();
    live.getXmlFragment('default').push([paragraph('Something')]);
    restoreSnapshot(live, Y.encodeStateAsUpdate(new Y.Doc()));
    expect(live.getXmlFragment('default').length).toBe(0);
  });
});

describe('base64ToBytes', () => {
  it('decodes what the API sends', () => {
    expect(Array.from(base64ToBytes('AQID'))).toEqual([1, 2, 3]);
    expect(base64ToBytes('')).toHaveLength(0);
  });
});
