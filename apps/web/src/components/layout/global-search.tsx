import { useQuery } from '@tanstack/react-query';
import { Loader2, Search } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Input } from '@/components/ui/input';
import { useOptionalOrg } from '@/features/organizations/org-context';
import { tasksApi } from '@/features/projects/projects-api';
import { StatusBadge } from '@/features/projects/task-parts';
import { pk } from '@/features/projects/use-projects';

/** Search for tasks across the whole organization (by title, description or a key like PT-12). */
export function GlobalSearch() {
  const orgCtx = useOptionalOrg();
  const navigate = useNavigate();
  const listId = useId();
  const [text, setText] = useState('');
  const [term, setTerm] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);

  // Wait for a short pause in typing before asking the server.
  useEffect(() => {
    const timer = setTimeout(() => setTerm(text.trim()), 250);
    return () => clearTimeout(timer);
  }, [text]);

  const orgId = orgCtx?.org.id ?? '';
  const filters = {
    q: term,
    includeSubtasks: true,
    sort: 'updatedAt',
    order: 'desc',
    limit: 8,
  } as const;
  const { data, isFetching } = useQuery({
    queryKey: pk.tasks(orgId, 'search', filters),
    queryFn: () => tasksApi.list(orgId, undefined, filters),
    enabled: Boolean(orgCtx) && term.length >= 2,
  });

  if (!orgCtx) {
    return (
      <div className="relative hidden max-w-md flex-1 sm:block">
        <Search
          className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2"
          aria-hidden
        />
        <Input
          disabled
          placeholder="Create an organization to search"
          aria-label="Search (needs an organization)"
          className="pl-9"
        />
      </div>
    );
  }

  const results = term.length >= 2 ? (data?.items ?? []) : [];

  function go(index: number) {
    const task = results[index];
    if (!task) return;
    setOpen(false);
    setText('');
    setTerm('');
    void navigate(`${orgCtx!.basePath}/projects/${task.projectId}/board?task=${task.id}`);
  }

  return (
    <div className="relative hidden max-w-md flex-1 sm:block">
      <Search
        className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2"
        aria-hidden
      />
      <Input
        role="combobox"
        aria-expanded={open && term.length >= 2}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={results[active] ? `${listId}-${active}` : undefined}
        aria-label="Search tasks"
        placeholder="Search tasks or keys like PT-12"
        className="pl-9"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setOpen(true);
          setActive(0);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActive((i) => Math.min(i + 1, results.length - 1));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive((i) => Math.max(i - 1, 0));
          } else if (e.key === 'Enter') go(active);
          else if (e.key === 'Escape') setOpen(false);
        }}
      />
      {open && term.length >= 2 && (
        <div className="bg-popover text-popover-foreground absolute top-full right-0 left-0 z-40 mt-1 overflow-hidden rounded-lg border shadow-md">
          {isFetching && results.length === 0 ? (
            <p className="text-muted-foreground flex items-center gap-2 px-3 py-3 text-sm">
              <Loader2 className="size-4 animate-spin" aria-hidden /> Searching…
            </p>
          ) : results.length === 0 ? (
            <p className="text-muted-foreground px-3 py-3 text-sm">No tasks match “{term}”.</p>
          ) : (
            <ul id={listId} role="listbox" aria-label="Search results">
              {results.map((t, i) => (
                <li
                  key={t.id}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={i === active}
                  // mousedown (not click) so the input does not lose focus and close the list first
                  onMouseDown={(e) => {
                    e.preventDefault();
                    go(i);
                  }}
                  onMouseEnter={() => setActive(i)}
                  className={`flex cursor-pointer items-center gap-3 px-3 py-2 text-sm ${i === active ? 'bg-accent' : ''}`}
                >
                  <span className="text-muted-foreground w-14 shrink-0 text-xs font-medium">
                    {t.key}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{t.title}</span>
                    <span className="text-muted-foreground block truncate text-xs">
                      {t.projectName}
                    </span>
                  </span>
                  <StatusBadge status={t.status} />
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
