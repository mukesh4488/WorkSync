import {
  CalendarRange,
  ChartColumn,
  FileText,
  FolderKanban,
  GitBranch,
  MessageSquare,
  ShieldCheck,
  Sparkles,
  Workflow,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { Logo } from '@/components/brand/logo';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

const features = [
  {
    icon: FolderKanban,
    title: 'Projects and tasks',
    text: 'Kanban, list and calendar views with assignees, labels, dependencies and comments.',
  },
  {
    icon: FileText,
    title: 'Live documents',
    text: 'Edit together in real time with presence, cursors, history and sharing controls.',
  },
  {
    icon: MessageSquare,
    title: 'Team chat',
    text: 'Channels, direct messages and threads, right next to the work they are about.',
  },
  {
    icon: CalendarRange,
    title: 'Sprints and capacity',
    text: 'Plan sprints, balance workload and track progress from real task data.',
  },
  {
    icon: GitBranch,
    title: 'GitHub integration',
    text: 'Link branches and pull requests to tasks and see development activity in context.',
  },
  {
    icon: Workflow,
    title: 'Workflow automation',
    text: 'Triggers, conditions and actions. When a pull request merges, update the task for you.',
  },
  {
    icon: ChartColumn,
    title: 'Analytics',
    text: 'Completion, workload and overdue work, calculated transparently from your own data.',
  },
  {
    icon: Sparkles,
    title: 'AI insights',
    text: 'Summaries and risk highlights over the information you are allowed to see.',
  },
];

export function LandingPage() {
  return (
    <div className="min-h-screen">
      <header className="mx-auto flex h-16 max-w-6xl items-center justify-between px-6">
        <Logo />
        <nav className="flex items-center gap-2" aria-label="Account">
          <Button asChild variant="ghost">
            <Link to="/login">Sign in</Link>
          </Button>
          <Button asChild>
            <Link to="/register">Get started</Link>
          </Button>
        </nav>
      </header>

      <main>
        <section className="mx-auto max-w-4xl px-6 pt-20 pb-16 text-center sm:pt-28">
          <Badge variant="secondary" className="mb-6 gap-1.5">
            <ShieldCheck className="size-3.5" aria-hidden /> Under active development
          </Badge>
          <h1 className="text-4xl font-semibold tracking-tight text-balance sm:text-6xl">
            The connected workspace for engineering teams
          </h1>
          <p className="text-muted-foreground mx-auto mt-6 max-w-2xl text-lg text-balance">
            Project management, real-time documents, team chat, sprint planning, GitHub and workflow
            automation — in one secure, multi-team platform.
          </p>
          <div className="mt-10 flex flex-wrap justify-center gap-3">
            <Button asChild size="lg">
              <Link to="/register">Create your account</Link>
            </Button>
            <Button asChild size="lg" variant="outline">
              <Link to="/login">Sign in</Link>
            </Button>
          </div>
        </section>

        <section aria-labelledby="features" className="mx-auto max-w-6xl px-6 pb-24">
          <h2 id="features" className="mb-2 text-center text-2xl font-semibold tracking-tight">
            Everything your team needs, together
          </h2>
          <p className="text-muted-foreground mb-10 text-center text-sm">
            WorkSync is being built in stages. Accounts and sign-in work today; the modules below
            are on the roadmap.
          </p>
          <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {features.map(({ icon: Icon, title, text }) => (
              <li key={title} className="bg-card rounded-xl border p-5 shadow-xs">
                <span className="bg-accent text-accent-foreground mb-4 flex size-10 items-center justify-center rounded-lg">
                  <Icon className="size-5" aria-hidden />
                </span>
                <h3 className="font-medium">{title}</h3>
                <p className="text-muted-foreground mt-1.5 text-sm">{text}</p>
              </li>
            ))}
          </ul>
        </section>
      </main>

      <footer className="border-t py-8 text-center text-sm text-muted-foreground">
        © {new Date().getFullYear()} WorkSync
      </footer>
    </div>
  );
}
