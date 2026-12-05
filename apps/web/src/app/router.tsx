import { NotificationPreferencesPage } from '@/features/notifications/notification-preferences-page';
import { NotificationsPage } from '@/features/notifications/notifications-page';
import { createBrowserRouter, Navigate, type RouteObject } from 'react-router-dom';
import { AppShell } from '@/components/layout/app-shell';
import { ComingSoon } from '@/components/layout/coming-soon';
import { EXTRA_PLANNED_ROUTES, NAV_ITEMS } from '@/components/layout/nav-config';
import { AnalyticsPage } from '@/features/analytics/analytics-page';
import { AutomationsPage } from '@/features/automations/automations-page';
import { ExecutionPage } from '@/features/automations/execution-page';
import { HistoryPage } from '@/features/automations/history-page';
import { EditWorkflowPage, NewWorkflowPage } from '@/features/automations/workflow-editor-page';
import { ChatPage } from '@/features/chat/chat-page';
import { DocumentPage } from '@/features/documents/document-page';
import { DocumentsPage } from '@/features/documents/documents-page';
import { ForgotPasswordPage } from '@/features/auth/forgot-password-page';
import { LoginPage } from '@/features/auth/login-page';
import { RegisterPage } from '@/features/auth/register-page';
import { GuestOnly, RequireAuth } from '@/features/auth/route-guards';
import { CreateOrganizationPage } from '@/features/organizations/create-organization-page';
import { HomeRedirect } from '@/features/organizations/home-redirect';
import { InvitePage } from '@/features/organizations/invite-page';
import { MembersPage } from '@/features/organizations/members-page';
import { OrgDashboardPage } from '@/features/organizations/org-dashboard-page';
import { OrgLayout } from '@/features/organizations/org-layout';
import { IntegrationsPage } from '@/features/integrations/integrations-page';
import { OrgSettingsPage } from '@/features/organizations/org-settings-page';
import { WorkspaceSettingsPage } from '@/features/organizations/workspace-settings-page';
import { ActivityPage } from '@/features/projects/activity-page';
import { BoardPage } from '@/features/projects/board-page';
import { CalendarPage } from '@/features/projects/calendar-page';
import { ListPage } from '@/features/projects/list-page';
import { MyTasksPage } from '@/features/projects/my-tasks-page';
import { OverviewPage } from '@/features/projects/overview-page';
import { ProjectLayout } from '@/features/projects/project-layout';
import { ProjectSettingsPage } from '@/features/projects/project-settings-page';
import { ProjectsPage } from '@/features/projects/projects-page';
import { SprintPage } from '@/features/sprints/sprint-page';
import { SprintsPage } from '@/features/sprints/sprints-page';
import { ProfilePage } from '@/features/settings/profile-page';
import { SettingsLayout } from '@/features/settings/settings-layout';
import { LandingPage } from '@/pages/landing-page';
import { NotFoundPage } from '@/pages/not-found-page';

// One honest "coming later" page per roadmap screen, generated from the nav config.
// Paths are relative to /o/:orgSlug.
const plannedRoutes: RouteObject[] = [...NAV_ITEMS, ...EXTRA_PLANNED_ROUTES]
  .filter((item) => item.status === 'planned')
  .map((item) => ({
    path: item.to.replace(/^\//, ''),
    element: (
      <ComingSoon
        title={item.label}
        summary={item.summary}
        phase={item.phase}
        planned={item.planned}
      />
    ),
  }));

export const router = createBrowserRouter([
  { path: '/', element: <LandingPage /> },
  {
    element: <GuestOnly />,
    children: [
      { path: '/login', element: <LoginPage /> },
      { path: '/register', element: <RegisterPage /> },
      { path: '/forgot-password', element: <ForgotPasswordPage /> },
    ],
  },
  {
    element: <RequireAuth />,
    children: [
      // Sends the user to their organization (or to "create one").
      { path: '/dashboard', element: <HomeRedirect /> },
      { path: '/organizations/new', element: <CreateOrganizationPage /> },
      { path: '/invite/:token', element: <InvitePage /> },

      // Account settings that work even before the user has an organization.
      {
        element: <AppShell />,
        children: [
          {
            path: '/settings',
            element: <SettingsLayout />,
            children: [
              { index: true, element: <Navigate to="profile" replace /> },
              { path: 'profile', element: <ProfilePage /> },
            ],
          },
        ],
      },

      // Everything that belongs to one organization.
      {
        path: '/o/:orgSlug',
        element: <OrgLayout />,
        children: [
          {
            element: <AppShell />,
            children: [
              { index: true, element: <Navigate to="dashboard" replace /> },
              { path: 'dashboard', element: <OrgDashboardPage /> },
              { path: 'my-tasks', element: <MyTasksPage /> },
              { path: 'documents', element: <DocumentsPage /> },
              { path: 'documents/:docId', element: <DocumentPage /> },
              { path: 'messages', element: <ChatPage /> },
              { path: 'messages/:channelId', element: <ChatPage /> },
              { path: 'projects', element: <ProjectsPage /> },
              {
                path: 'projects/:projectId',
                element: <ProjectLayout />,
                children: [
                  { index: true, element: <Navigate to="board" replace /> },
                  { path: 'overview', element: <OverviewPage /> },
                  { path: 'board', element: <BoardPage /> },
                  { path: 'list', element: <ListPage /> },
                  { path: 'calendar', element: <CalendarPage /> },
                  { path: 'activity', element: <ActivityPage /> },
                  { path: 'settings', element: <ProjectSettingsPage /> },
                ],
              },
              { path: 'notifications', element: <NotificationsPage /> },
              { path: 'automations', element: <AutomationsPage /> },
              { path: 'automations/new', element: <NewWorkflowPage /> },
              { path: 'automations/:workflowId', element: <EditWorkflowPage /> },
              { path: 'automations/:workflowId/history', element: <HistoryPage /> },
              { path: 'automations/:workflowId/history/:executionId', element: <ExecutionPage /> },
              { path: 'analytics', element: <AnalyticsPage /> },
              { path: 'sprints', element: <SprintsPage /> },
              { path: 'sprints/:sprintId', element: <SprintPage /> },
              ...plannedRoutes,
              {
                path: 'settings',
                element: <SettingsLayout />,
                children: [
                  { index: true, element: <Navigate to="profile" replace /> },
                  { path: 'profile', element: <ProfilePage /> },
                  { path: 'organization', element: <OrgSettingsPage /> },
                  { path: 'workspace', element: <WorkspaceSettingsPage /> },
                  { path: 'members', element: <MembersPage /> },
                  { path: 'integrations', element: <IntegrationsPage /> },
                  { path: 'notifications', element: <NotificationPreferencesPage /> },
                ],
              },
            ],
          },
        ],
      },
    ],
  },
  { path: '*', element: <NotFoundPage /> },
]);
