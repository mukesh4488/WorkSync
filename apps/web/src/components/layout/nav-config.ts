import {
  CalendarRange,
  ChartColumn,
  FileText,
  FolderKanban,
  GitBranch,
  LayoutDashboard,
  MessageSquare,
  Settings,
  SquareCheckBig,
  Workflow,
  type LucideIcon,
} from 'lucide-react';

export interface NavItem {
  label: string;
  to: string;
  icon: LucideIcon;
  /** 'ready' = implemented. 'planned' = shows an honest "coming later" page. */
  status: 'ready' | 'planned';
  phase?: number; // roadmap phase that delivers it
  summary?: string;
  planned?: string[]; // what the page will contain
}

export const NAV_ITEMS: NavItem[] = [
  { label: 'Dashboard', to: '/dashboard', icon: LayoutDashboard, status: 'ready' },
  {
    label: 'My Tasks',
    to: '/my-tasks',
    icon: SquareCheckBig,
    status: 'ready',
  },
  {
    label: 'Projects',
    to: '/projects',
    icon: FolderKanban,
    status: 'ready',
  },
  {
    label: 'Documents',
    to: '/documents',
    icon: FileText,
    status: 'ready',
  },
  {
    label: 'Messages',
    to: '/messages',
    icon: MessageSquare,
    status: 'ready',
  },
  {
    label: 'Sprints',
    to: '/sprints',
    icon: CalendarRange,
    status: 'ready',
  },
  {
    label: 'Automations',
    to: '/automations',
    icon: Workflow,
    status: 'ready',
  },
  {
    label: 'GitHub',
    to: '/github',
    icon: GitBranch,
    status: 'planned',
    phase: 9,
    summary: 'Connect repositories and link pull requests to tasks.',
    planned: [
      'Connect with GitHub OAuth',
      'Pull request and branch tracking',
      'Development activity timeline',
    ],
  },
  {
    label: 'Analytics',
    to: '/analytics',
    icon: ChartColumn,
    status: 'planned',
    phase: 12,
    summary: 'Understand progress with real project data.',
    planned: ['Completion rates and workload charts', 'Overdue work', 'Date and project filters'],
  },
  { label: 'Settings', to: '/settings/profile', icon: Settings, status: 'ready' },
];

/** Pages reachable by URL that are not in the sidebar and are not built yet (none right now). */
export const EXTRA_PLANNED_ROUTES: (Omit<NavItem, 'icon' | 'label'> & { label: string })[] = [];
