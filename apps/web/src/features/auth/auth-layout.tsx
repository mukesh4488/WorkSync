import { GitBranch, Radio, Workflow } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Logo } from '@/components/brand/logo';

const highlights = [
  { icon: Radio, text: 'Edit documents together in real time' },
  { icon: GitBranch, text: 'Link pull requests to tasks' },
  { icon: Workflow, text: 'Automate repetitive team workflows' },
];

/** Two-column layout used by the login and register screens. */
export function AuthLayout({
  title,
  subtitle,
  children,
  footer,
}: {
  title: string;
  subtitle: string;
  children: ReactNode;
  footer: ReactNode;
}) {
  return (
    <div className="grid min-h-screen xl:grid-cols-2">
      <div className="flex flex-col px-6 py-8 sm:px-10">
        <Link to="/" className="w-fit" aria-label="WorkSync home">
          <Logo />
        </Link>
        <main className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center py-10">
          <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
          <p className="text-muted-foreground mt-1.5 text-sm">{subtitle}</p>
          <div className="mt-8">{children}</div>
          <div className="text-muted-foreground mt-6 text-center text-sm">{footer}</div>
        </main>
      </div>

      <aside className="bg-primary text-primary-foreground relative hidden flex-col justify-between overflow-hidden p-12 xl:flex">
        <div
          aria-hidden
          className="absolute -top-24 -right-24 size-96 rounded-full bg-white/10 blur-3xl"
        />
        <div />
        <div className="relative max-w-md space-y-8">
          <h2 className="text-3xl leading-tight font-semibold tracking-tight">
            One connected workspace for your whole engineering workflow.
          </h2>
          <ul className="space-y-4">
            {highlights.map(({ icon: Icon, text }) => (
              <li key={text} className="flex items-center gap-3 text-primary-foreground/90">
                <span className="flex size-9 items-center justify-center rounded-lg bg-white/15">
                  <Icon className="size-4.5" aria-hidden />
                </span>
                {text}
              </li>
            ))}
          </ul>
        </div>
        <p className="relative text-sm text-primary-foreground/70">
          Projects · Documents · Chat · Sprints · GitHub · Automation
        </p>
      </aside>
    </div>
  );
}
