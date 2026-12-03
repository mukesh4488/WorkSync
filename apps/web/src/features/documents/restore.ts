import { DOCUMENT_FRAGMENT } from '@worksync/shared';
import * as Y from 'yjs';

/** Base64 (as sent by the API) -> bytes. */
export function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Puts an older version's content back into the live document. It is done as an ordinary edit
 * (delete everything, insert the old content), so everyone editing sees the change at once, nothing
 * is lost from the history, and the server's permission checks still apply (a read-only
 * connection simply cannot do it).
 */
export function restoreSnapshot(live: Y.Doc, snapshot: Uint8Array): void {
  const old = new Y.Doc();
  Y.applyUpdate(old, snapshot);
  const source = old.getXmlFragment(DOCUMENT_FRAGMENT);
  const target = live.getXmlFragment(DOCUMENT_FRAGMENT);
  live.transact(() => {
    target.delete(0, target.length);
    target.insert(
      0,
      source
        .toArray()
        .filter((node): node is Y.XmlElement | Y.XmlText => !(node instanceof Y.XmlHook))
        .map((node) => node.clone()),
    );
  });
  old.destroy();
}
