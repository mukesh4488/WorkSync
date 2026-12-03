import type { TaskGitHubLinkDto } from '@worksync/shared';
import { GitMerge, GitPullRequest, GitPullRequestClosed } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { safeHttpsUrl } from './connect-result';

const STATE = {
  OPEN: { label: 'Open', Icon: GitPullRequest },
  CLOSED: { label: 'Closed', Icon: GitPullRequestClosed },
  MERGED: { label: 'Merged', Icon: GitMerge },
} as const;

/** Pull requests linked to a task. Shown only when there are some. */
export function GitHubLinksSection({ links }: { links: TaskGitHubLinkDto[] }) {
  if (links.length === 0) return null;
  return (
    <section aria-label="GitHub" className="space-y-2">
      <h3 className="text-sm font-medium">GitHub</h3>
      <ul className="space-y-1.5">
        {links.map((l) => {
          const state = STATE[l.prState ?? 'OPEN'];
          const url = safeHttpsUrl(l.url);
          const text = `${l.repository}#${l.externalId}${l.title ? ` ${l.title}` : ''}`;
          return (
            <li key={l.id} className="flex items-center gap-2 text-sm">
              <state.Icon className="text-muted-foreground size-4 shrink-0" aria-hidden />
              {url ? (
                <a
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="min-w-0 flex-1 truncate underline-offset-2 hover:underline"
                >
                  {text}
                </a>
              ) : (
                <span className="min-w-0 flex-1 truncate">{text}</span>
              )}
              <Badge variant={l.prState === 'MERGED' ? 'default' : 'secondary'}>
                {state.label}
              </Badge>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
