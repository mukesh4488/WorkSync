import { z } from 'zod';
import type { DocumentGrant, DocumentLevel } from './document-access';
import type { UserRef } from './projects';

// ----------------------------------------------------------------- Limits

/** A document's saved content may not grow beyond this (protects the database and the server). */
export const DOCUMENT_MAX_BYTES = 5 * 1024 * 1024;
export const DOCUMENT_TITLE_MAX = 200;
export const DOCUMENT_VERSION_LABEL_MAX = 100;
export const DOCUMENT_COMMENT_MAX = 2000;
/** At most this many people can be given access to one document. */
export const DOCUMENT_MAX_GRANTS = 100;
/** Per document. When exceeded, the oldest automatic versions are removed first. */
export const DOCUMENT_MAX_VERSIONS = 50;
/** An automatic version is saved at most this often (while the document is being edited). */
export const DOCUMENT_AUTO_VERSION_MINUTES = 10;

/** Where the collaboration server is reachable from the browser (the dev server / proxy forwards it). */
export const COLLAB_PATH = '/collab';
/** The shared Yjs structure that the editor stores its content in. */
export const DOCUMENT_FRAGMENT = 'default';

// --------------------------------------------------------------- Requests

export const documentTitleSchema = z
  .string()
  .trim()
  .min(1, 'Give the document a title')
  .max(DOCUMENT_TITLE_MAX, `At most ${DOCUMENT_TITLE_MAX} characters`);

export const createDocumentSchema = z.object({
  workspaceId: z.uuid(),
  projectId: z.uuid().nullish(),
  title: documentTitleSchema,
});
export type CreateDocumentInput = z.infer<typeof createDocumentSchema>;

export const updateDocumentSchema = z.object({ title: documentTitleSchema });
export type UpdateDocumentInput = z.infer<typeof updateDocumentSchema>;

export const setDocumentRestrictedSchema = z.object({ restricted: z.boolean() });
export type SetDocumentRestrictedInput = z.infer<typeof setDocumentRestrictedSchema>;

export const documentGrantLevelSchema = z.enum(['VIEW', 'COMMENT', 'EDIT']);
export const shareDocumentSchema = z.object({
  userId: z.uuid(),
  level: documentGrantLevelSchema,
});
export type ShareDocumentInput = z.infer<typeof shareDocumentSchema>;

export const documentCommentBodySchema = z
  .string()
  .trim()
  .min(1, 'Write something first')
  .max(DOCUMENT_COMMENT_MAX, `At most ${DOCUMENT_COMMENT_MAX} characters`);
export const createDocumentCommentSchema = z.object({ body: documentCommentBodySchema });
export type CreateDocumentCommentInput = z.infer<typeof createDocumentCommentSchema>;
export const updateDocumentCommentSchema = z
  .object({
    body: documentCommentBodySchema.optional(),
    resolved: z.boolean().optional(),
  })
  .refine((v) => v.body !== undefined || v.resolved !== undefined, 'Nothing to change');
export type UpdateDocumentCommentInput = z.infer<typeof updateDocumentCommentSchema>;

export const listDocumentsQuerySchema = z.object({
  workspaceId: z.uuid().optional(),
  projectId: z.uuid().optional(),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type ListDocumentsQuery = z.infer<typeof listDocumentsQuerySchema>;

// -------------------------------------------------------------- Responses

export interface DocumentDto {
  id: string;
  title: string;
  workspaceId: string;
  project: { id: string; key: string; name: string } | null;
  /** True when the document's project is archived: it can be read but not changed. */
  readOnly: boolean;
  /** Only the author, people it is shared with, and organization Owners/Admins can see it. */
  restricted: boolean;
  /** What the caller may do here right now (never NONE: those documents answer "not found"). */
  myLevel: Exclude<DocumentLevel, 'NONE'>;
  /** The caller may share it and switch "restricted" on or off. */
  canShare: boolean;
  createdBy: UserRef;
  createdAt: string;
  updatedAt: string;
}

export interface DocumentGrantDto {
  user: UserRef;
  level: DocumentGrant;
  createdAt: string;
}

export interface DocumentCommentDto {
  id: string;
  documentId: string;
  author: UserRef;
  body: string;
  editedAt: string | null;
  resolved: boolean;
  createdAt: string;
  /** The caller may edit this comment (its author, with comment rights). */
  canEdit: boolean;
  /** The caller may delete it (its author, or someone who manages sharing). */
  canDelete: boolean;
}

export interface DocumentVersionDto {
  id: string;
  label: string | null;
  createdBy: UserRef | null;
  createdAt: string;
  sizeBytes: number;
}

// ------------------------------------------- Messages over the live connection

/** Browser -> collaboration server (sent on the document's own connection, so access is already checked). */
export const collabRequestSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('save_version'),
    label: z.string().trim().max(DOCUMENT_VERSION_LABEL_MAX).optional(),
  }),
]);
export type CollabRequest = z.infer<typeof collabRequestSchema>;

/** Collaboration server -> browser */
export type CollabReply =
  { type: 'version_saved'; versionId: string } | { type: 'error'; message: string };
