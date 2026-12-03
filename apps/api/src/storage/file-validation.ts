import { fileExtension } from '@worksync/shared';

/**
 * Decides what an uploaded file REALLY is, from its bytes. A browser (or an attacker) can claim
 * any name or content type, so neither is trusted: a program renamed "photo.png" is detected as a
 * program and refused. Only types we explicitly allow get through.
 */

export type FileKind = 'png' | 'jpeg' | 'gif' | 'webp' | 'pdf' | 'zip' | 'text';

const startsWith = (buf: Buffer, bytes: number[], offset = 0): boolean =>
  buf.length >= offset + bytes.length && bytes.every((b, i) => buf[offset + i] === b);
const ascii = (text: string): number[] => [...text].map((c) => c.charCodeAt(0));

/** Is this entire buffer plain UTF-8 text (no binary bytes)? */
// Control characters that real text files do not contain (tab, line feed, form feed and carriage
// return are allowed). Programs and other binary formats are full of them.
// eslint-disable-next-line no-control-regex
const BINARY_CONTROL_CHARS = /[\u0000-\u0008\u000B\u000E-\u001F\u007F]/;

function isPlainText(buf: Buffer): boolean {
  if (buf.subarray(0, 8000).includes(0)) return false; // NUL bytes only appear in binary files
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return false; // not valid UTF-8
  }
  return !BINARY_CONTROL_CHARS.test(text);
}

/** The file's real type by its content, or null if it is not one of the allowed kinds. */
export function detectKind(buf: Buffer): FileKind | null {
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (startsWith(buf, ascii('GIF87a')) || startsWith(buf, ascii('GIF89a'))) return 'gif';
  if (startsWith(buf, ascii('RIFF')) && startsWith(buf, ascii('WEBP'), 8)) return 'webp';
  if (startsWith(buf, ascii('%PDF-'))) return 'pdf';
  if (startsWith(buf, [0x50, 0x4b, 0x03, 0x04])) return 'zip'; // also .docx/.xlsx/.pptx
  if (isPlainText(buf)) return 'text';
  return null;
}

/** Which content kind each allowed extension must have. */
const EXTENSION_KIND: Record<string, FileKind> = {
  png: 'png',
  jpg: 'jpeg',
  jpeg: 'jpeg',
  gif: 'gif',
  webp: 'webp',
  pdf: 'pdf',
  zip: 'zip',
  docx: 'zip',
  xlsx: 'zip',
  pptx: 'zip',
  txt: 'text',
  md: 'text',
  csv: 'text',
  json: 'text',
  log: 'text',
};

/**
 * The type we store and later send back. Text files are always served as plain text, never as
 * HTML or JavaScript, even if their content looks like it.
 */
const STORED_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  pdf: 'application/pdf',
  zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain; charset=utf-8',
  md: 'text/plain; charset=utf-8',
  csv: 'text/plain; charset=utf-8',
  json: 'text/plain; charset=utf-8',
  log: 'text/plain; charset=utf-8',
};

export type Classification =
  { ok: true; mimeType: string; extension: string } | { ok: false; reason: string };

/** Is this file (name + bytes) acceptable? Both the extension and the content must agree. */
export function classifyFile(cleanName: string, buf: Buffer): Classification {
  const extension = fileExtension(cleanName);
  const wanted = EXTENSION_KIND[extension];
  if (!wanted) {
    return {
      ok: false,
      reason: `“.${extension || 'none'}” files are not allowed. Allowed types: ${Object.keys(EXTENSION_KIND).join(', ')}.`,
    };
  }
  const actual = detectKind(buf);
  if (actual !== wanted) {
    return {
      ok: false,
      reason: 'The file’s content does not match its extension, so it was rejected.',
    };
  }
  return { ok: true, mimeType: STORED_MIME[extension]!, extension };
}

// Characters that can disguise a file name: control characters, and invisible "direction" marks
// that can make "invoice-fdp.exe" display as "invoice-exe.pdf".
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;
const INVISIBLE_CHARS = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const UNSAFE_CHARS = /[<>:"|?*]/g;

/** A safe display name: no folders, no control or invisible characters, bounded length. */
export function sanitizeFileName(raw: string, maxLength = 150): string {
  let name = raw.split(/[\\/]/).pop() ?? ''; // "../../etc/passwd.txt" -> "passwd.txt"
  name = name
    .replace(CONTROL_CHARS, '')
    .replace(INVISIBLE_CHARS, '')
    .replace(UNSAFE_CHARS, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '') // no hidden files like ".htaccess"
    .replace(/[. ]+$/, ''); // Windows drops trailing dots and spaces
  if (name.length > maxLength) {
    const ext = fileExtension(name);
    const keep = ext ? maxLength - ext.length - 1 : maxLength;
    name = ext ? `${name.slice(0, keep)}.${ext}` : name.slice(0, keep);
  }
  return name || 'file';
}

/**
 * Value for the Content-Disposition header. Always "attachment" so the browser downloads the
 * file instead of showing it. The name is written twice: a plain-ASCII fallback, and the full
 * UTF-8 name in the standard encoded form. Quotes and line breaks cannot appear in either, so
 * the header cannot be broken or injected into.
 */
export function contentDisposition(fileName: string): string {
  const fallback = fileName.replace(/[^A-Za-z0-9._ -]/g, '_');
  const encoded = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
