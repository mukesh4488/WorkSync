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
    status: 'planned',
    phase: 5,
    summary: 'Everything assigned to you, across all projects.',
    planned: [
      'Tasks grouped by due date and priority',
      'Quick status changes',
      'Overdue highlights',
    ],
  },
  {
    label: 'Projects',
    to: '/projects',
    icon: FolderKanban,
    status: 'planned',
    phase: 5,
    summary: 'Plan work with Kanban, list and calendar views.',
    planned: [
      'Kanban board with drag and drop',
      'Task details, comments and subtasks',
      'Search and filters',
    ],
  },
  {
    label: 'Documents',
    to: '/documents',
    icon: FileText,
    status: 'planned',
    phase: 6,
    summary: 'Write together in real time.',
    planned: [
      'Live multi-user editing with cursors',
      'Version history and restore',
      'Sharing and permissions',
    ],
  },
  {
    label: 'Messages',
    to: '/messages',
    icon: MessageSquare,
    status: 'planned',
    phase: 7,
    summary: 'Team channels and direct messages.',
    planned: [
      'Public and private channels',
      'Threads and mentions',
      'Typing indicators and presence',
    ],
  },
  {
    label: 'Sprints',
    to: '/sprints',
    icon: CalendarRange,
    status: 'planned',
    phase: 8,
    summary: 'Plan sprints and balance team workload.',
    planned: ['Sprint planning and goals', 'Capacity and workload', 'Progress tracking'],
  },
  {
    label: 'Automations',
    to: '/automations',
    icon: Workflow,
    status: 'planned',
    phase: 10,
    summary: 'Automate work with triggers, conditions and actions.',
    planned: ['Visual workflow builder', 'Execution history and retries', 'GitHub-triggered rules'],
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

/** Pages reachable by URL that are not in the sidebar. */
export const EXTRA_PLANNED_ROUTES: (Omit<NavItem, 'icon' | 'label'> & { label: string })[] = [
  {
    label: 'Notifications',
    to: '/notifications',
    status: 'planned',
    phase: 11,
    summary: 'Your notification centre and activity feed.',
    planned: ['Unread counts and mark as read', 'Notification preferences', 'Real-time delivery'],
  },
];
