import {
  Permission,
  type AvailableRepositoryDto,
  type GitHubRepositoryDto,
} from '@worksync/shared';
import { GitBranch, Loader2, Lock, Plug, Trash2, Unplug } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import { SectionHeader } from '@/components/layout/section-header';
import { ConfirmDialog } from '@/components/ui-extra/confirm-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { useOrg } from '@/features/organizations/org-context';
import { useWorkspaces } from '@/features/organizations/use-organizations';
import { toastError } from '@/lib/toast-error';
import { CONNECT_MESSAGES, isSafeRedirect } from './connect-result';
import { useAvailableRepositories, useGitHub, useGitHubMutations } from './use-github';

/** Reads "?github=..." once (set by the server after GitHub sends the person back) and clears it. */
function useConnectResult() {
  const [params, setParams] = useSearchParams();
  const code = params.get('github');
  useEffect(() => {
    if (!code) return;
    const message = CONNECT_MESSAGES[code] ?? CONNECT_MESSAGES.failed!;
    if (message.ok) toast.success(message.text);
    else toast.error(message.text);
    setParams(
      (prev) => {
        prev.delete('github');
        return prev;
      },
      { replace: true },
    );
  }, [code, setParams]);
}

function AttachedRow({
  repo,
  workspaceName,
  canManage,
  orgId,
}: {
  repo: GitHubRepositoryDto;
  workspaceName: string;
  canManage: boolean;
  orgId: string;
}) {
  const { detach } = useGitHubMutations(orgId);
  const [confirm, setConfirm] = useState(false);
  return (
    <li className="flex flex-wrap items-center gap-3 py-3">
      <GitBranch className="text-muted-foreground size-4" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{repo.fullName}</p>
        <p className="text-muted-foreground text-xs">Linked to workspace “{workspaceName}”</p>
      </div>
      {!repo.isActive && <Badge variant="secondary">Inactive</Badge>}
      {canManage && (
        <>
          <Button
            size="icon"
            variant="ghost"
            aria-label={`Remove ${repo.fullName}`}
            onClick={() => setConfirm(true)}
          >
            <Trash2 />
          </Button>
          <ConfirmDialog
            open={confirm}
            onOpenChange={setConfirm}
            title={`Remove ${repo.fullName}?`}
            description="WorkSync stops listening to this repository and its webhook is removed from GitHub. Existing task links stay."
            confirmLabel="Remove repository"
            destructive
            pending={detach.isPending}
            onConfirm={() =>
              detach.mutate(repo.id, {
                onSuccess: () => {
                  setConfirm(false);
                  toast.success('Repository removed');
                },
                onError: toastError,
              })
            }
          />
        </>
      )}
    </li>
  );
}

function AddRepository({ orgId }: { orgId: string }) {
  const [open, setOpen] = useState(false);
  const { data: workspaces = [] } = useWorkspaces(orgId);
  const available = useAvailableRepositories(orgId, open);
  const { attach } = useGitHubMutations(orgId);
  const [workspaceId, setWorkspaceId] = useState('');
  const chosenWorkspace = workspaceId || workspaces[0]?.id || '';

  if (!open) {
    return (
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        <GitBranch /> Add a repository
      </Button>
    );
  }
  const repos = (available.data ?? []).filter((r) => !r.attachedRepositoryId);
  function add(repo: AvailableRepositoryDto) {
    attach.mutate(
      { workspaceId: chosenWorkspace, githubRepoId: repo.githubRepoId },
      {
        onSuccess: () => toast.success(`${repo.fullName} added`),
        onError: toastError,
      },
    );
  }
  return (
    <div className="space-y-3 rounded-md border p-4">
      <div className="flex flex-wrap items-center gap-3">
        <p className="text-sm font-medium">Link repositories to workspace</p>
        <Select value={chosenWorkspace} onValueChange={setWorkspaceId}>
          <SelectTrigger className="w-56" aria-label="Workspace for the new repository">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {workspaces.map((w) => (
              <SelectItem key={w.id} value={w.id}>
                {w.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
          Close
        </Button>
      </div>
      <p className="text-muted-foreground text-xs">
        Only repositories you administer on GitHub are listed, because adding a webhook needs admin
        access. Tasks in this workspace can be linked to its pull requests.
      </p>
      {available.isPending && <Skeleton className="h-16 w-full" />}
      {available.isError && (
        <p role="alert" className="text-destructive text-sm">
          Could not load repositories from GitHub. Try again, or disconnect and reconnect.
        </p>
      )}
      {available.data && repos.length === 0 && (
        <p className="text-muted-foreground text-sm">No more repositories to add.</p>
      )}
      <ul className="divide-y">
        {repos.map((r) => (
          <li key={r.githubRepoId} className="flex items-center gap-3 py-2">
            <p className="min-w-0 flex-1 truncate text-sm">
              {r.fullName}{' '}
              {r.private && <Lock className="inline size-3" aria-label="Private repository" />}
            </p>
            <Button
              size="sm"
              disabled={attach.isPending || !chosenWorkspace}
              onClick={() => add(r)}
              aria-label={`Add ${r.fullName}`}
            >
              {attach.isPending && attach.variables?.githubRepoId === r.githubRepoId && (
                <Loader2 className="animate-spin" aria-hidden />
              )}
              Add
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function IntegrationsPage() {
  const { org, can } = useOrg();
  const canManage = can(Permission.INTEGRATION_MANAGE);
  const { data, isPending, isError } = useGitHub(org.id);
  const { data: workspaces = [] } = useWorkspaces(org.id);
  const { connect, disconnect } = useGitHubMutations(org.id);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  useConnectResult();

  function startConnect() {
    connect.mutate(undefined, {
      onSuccess: (url) => {
        if (isSafeRedirect(url)) window.location.assign(url);
        else toast.error('GitHub could not be reached. Please try again.');
      },
      onError: toastError,
    });
  }

  return (
    <div className="max-w-3xl space-y-6">
      <SectionHeader
        title="Integrations"
        description="Connect outside tools to this organization."
      />
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            GitHub
            {data?.connected && <Badge variant="secondary">Connected</Badge>}
          </CardTitle>
          <CardDescription>
            Link pull requests to tasks by putting the task key (for example WS-12) in the pull
            request title or branch name. A project can also complete a task when its pull request
            is merged.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {isPending && <Skeleton className="h-20 w-full" />}
          {isError && (
            <p role="alert" className="text-destructive text-sm">
              Could not load the GitHub connection. Please refresh.
            </p>
          )}
          {data && !data.configured && (
            <div className="text-sm">
              <p className="font-medium">GitHub is not set up on this server.</p>
              <p className="text-muted-foreground mt-1">
                A server administrator needs to add the GitHub settings first. See “GitHub
                integration” in the setup guide (docs/SETUP_GUIDE.md).
              </p>
            </div>
          )}
          {data?.configured && !data.connected && (
            <div className="space-y-3">
              <p className="text-muted-foreground text-sm">
                {canManage
                  ? 'You will be sent to GitHub to approve access, then brought back here.'
                  : 'Only an Admin or Owner can connect GitHub.'}
              </p>
              {canManage && (
                <Button onClick={startConnect} disabled={connect.isPending}>
                  {connect.isPending ? <Loader2 className="animate-spin" aria-hidden /> : <Plug />}
                  Connect GitHub
                </Button>
              )}
            </div>
          )}
          {data?.connected && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-3">
                <p className="flex-1 text-sm">
                  Connected as <span className="font-medium">@{data.login}</span>
                </p>
                {canManage && (
                  <>
                    <Button variant="outline" size="sm" onClick={() => setConfirmDisconnect(true)}>
                      <Unplug /> Disconnect
                    </Button>
                    <ConfirmDialog
                      open={confirmDisconnect}
                      onOpenChange={setConfirmDisconnect}
                      title="Disconnect GitHub?"
                      description="All repositories are removed and their webhooks are deleted from GitHub. Existing task links stay."
                      confirmLabel="Disconnect"
                      destructive
                      pending={disconnect.isPending}
                      onConfirm={() =>
                        disconnect.mutate(undefined, {
                          onSuccess: () => {
                            setConfirmDisconnect(false);
                            toast.success('GitHub disconnected');
                          },
                          onError: toastError,
                        })
                      }
                    />
                  </>
                )}
              </div>
              <div>
                <h3 className="mb-1 text-sm font-medium">Repositories</h3>
                {data.repositories.length === 0 ? (
                  <p className="text-muted-foreground text-sm">No repositories added yet.</p>
                ) : (
                  <ul className="divide-y">
                    {data.repositories.map((r) => (
                      <AttachedRow
                        key={r.id}
                        repo={r}
                        orgId={org.id}
                        canManage={canManage}
                        workspaceName={
                          workspaces.find((w) => w.id === r.workspaceId)?.name ?? 'a workspace'
                        }
                      />
                    ))}
                  </ul>
                )}
              </div>
              {canManage && <AddRepository orgId={org.id} />}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
