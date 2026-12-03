import type { UserRef } from './projects';

/** Limits shared by the API (enforced) and the web app (friendly early warning). */
export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024; // 10 MB
export const ATTACHMENT_MAX_PER_TASK = 25;

/**
 * File types that may be attached. The server decides a file's real type from its CONTENT, so
 * this list is about what is allowed, not about trusting the extension. SVG, HTML and scripts are
 * deliberately NOT allowed (they can run code when opened in a browser).
 */
export const ATTACHMENT_EXTENSIONS = [
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'pdf',
  'txt',
  'md',
  'csv',
  'json',
  'log',
  'zip',
  'docx',
  'xlsx',
  'pptx',
] as const;

export interface AttachmentDto {
  id: string;
  taskId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  uploadedBy: UserRef;
  createdAt: string;
}

export function fileExtension(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot > 0 ? fileName.slice(dot + 1).toLowerCase() : '';
}

/** 1536 -> "1.5 KB". */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/**
 * Quick check in the browser before uploading (the server checks again, and is the real authority).
 * Returns a message when the file is clearly not acceptable, otherwise null.
 */
export function checkFileBeforeUpload(file: { name: string; size: number }): string | null {
  if (file.size === 0) return 'This file is empty.';
  if (file.size > ATTACHMENT_MAX_BYTES) {
    return `This file is ${formatBytes(file.size)}; the limit is ${formatBytes(ATTACHMENT_MAX_BYTES)}.`;
  }
  const ext = fileExtension(file.name);
  if (!(ATTACHMENT_EXTENSIONS as readonly string[]).includes(ext)) {
    return `“.${ext || '?'}” files are not allowed. Allowed: ${ATTACHMENT_EXTENSIONS.join(', ')}.`;
  }
  return null;
}
