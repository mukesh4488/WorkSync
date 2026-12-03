import { z } from 'zod';

// ------------------------------------------------------------- Task keys in text

export interface TaskKeyRef {
  /** Project key in capitals, e.g. "WS". */
  projectKey: string;
  number: number;
}

/** Most task references read from one pull request (keeps one event's work bounded). */
export const GITHUB_MAX_TASK_REFS = 10;

const TASK_KEY = /(?<![A-Za-z0-9])([A-Za-z][A-Za-z0-9]{1,9})-(\d{1,9})(?![A-Za-z0-9])/g;

/**
 * Finds task keys such as "WS-12" in a pull request title or branch name
 * ("feature/ws-12-login" gives WS-12). Order of first appearance, no duplicates. Whether a key
 * really belongs to a task is decided later, against the repository's own workspace.
 */
export function parseTaskKeys(text: string | null | undefined): TaskKeyRef[] {
  if (!text) return [];
  const seen = new Set<string>();
  const found: TaskKeyRef[] = [];
  for (const match of text.matchAll(TASK_KEY)) {
    const ref = { projectKey: match[1]!.toUpperCase(), number: Number(match[2]) };
    const id = `${ref.projectKey}-${ref.number}`;
    if (ref.number < 1 || seen.has(id)) continue;
    seen.add(id);
    found.push(ref);
    if (found.length >= GITHUB_MAX_TASK_REFS) break;
  }
  return found;
}

// ----------------------------------------------------------------- Requests

/** Attach one of the repositories GitHub says the connected account can administer. */
export const attachRepositorySchema = z.object({
  workspaceId: z.uuid(),
  /** GitHub's numeric repository id, as a string (taken from the "available" list). */
  githubRepoId: z.string().regex(/^\d{1,20}$/, 'Invalid repository id'),
});
export type AttachRepositoryInput = z.infer<typeof attachRepositorySchema>;

export const availableReposQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(50).default(1),
});
export type AvailableReposQuery = z.infer<typeof availableReposQuerySchema>;

// ---------------------------------------------------------------- Responses

export interface GitHubRepositoryDto {
  id: string;
  workspaceId: string;
  githubRepoId: string;
  fullName: string;
  defaultBranch: string;
  isActive: boolean;
  createdAt: string;
}

export interface GitHubConnectionDto {
  /** False when the server has no GitHub app settings: nothing can be connected. */
  configured: boolean;
  connected: boolean;
  /** The GitHub account that connected (never the token). */
  login: string | null;
  connectedAt: string | null;
  repositories: GitHubRepositoryDto[];
}

export interface AvailableRepositoryDto {
  githubRepoId: string;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  /** Set when this repository is already attached in this organization. */
  attachedRepositoryId: string | null;
}

export interface TaskGitHubLinkDto {
  id: string;
  kind: 'BRANCH' | 'PULL_REQUEST' | 'COMMIT';
  repository: string;
  externalId: string;
  title: string | null;
  branchName: string | null;
  url: string | null;
  prState: 'OPEN' | 'CLOSED' | 'MERGED' | null;
}
