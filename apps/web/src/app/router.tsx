import { createBrowserRouter, Navigate, type RouteObject } from 'react-router-dom';
import { AppShell } from '@/components/layout/app-shell';
import { ComingSoon } from '@/components/layout/coming-soon';
import { EXTRA_PLANNED_ROUTES, NAV_ITEMS } from '@/components/layout/nav-config';
import { ForgotPasswordPage } from '@/features/auth/forgot-password-page';
import { LoginPage } from '@/features/auth/login-page';
import { RegisterPage } from '@/features/auth/register-page';
import { GuestOnly, RequireAuth } from '@/features/auth/route-guards';
import { ProfilePage } from '@/features/settings/profile-page';
import { SettingsLayout } from '@/features/settings/settings-layout';
import { DashboardPage } from '@/pages/dashboard-page';
import { LandingPage } from '@/pages/landing-page';
import { NotFoundPage } from '@/pages/not-found-page';

// One honest "coming later" page per roadmap screen, generated from the nav config.
const plannedRoutes: RouteObject[] = [...NAV_ITEMS, ...EXTRA_PLANNED_ROUTES]
  .filter((item) => item.status === 'planned')
  .map((item) => ({
    path: item.to,
    element: (
      <ComingSoon
        title={item.label}
        summary={item.summary}
        phase={item.phase}
        planned={item.planned}
      />
    ),
  }));

const plannedSettings = [
  {
    path: 'organization',
    title: 'Organization settings',
    planned: ['Name and details', 'Ownership transfer', 'Delete organization (with safeguards)'],
  },
  {
    path: 'workspace',
    title: 'Workspace settings',
    planned: ['Workspace name and description', 'Create and switch workspaces'],
  },
  {
    path: 'members',
    title: 'Members & roles',
    planned: ['Invite members by email', 'Assign roles', 'Remove members'],
  },
];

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
      {
        element: <AppShell />,
        children: [
          { path: '/dashboard', element: <DashboardPage /> },
          ...plannedRoutes,
          {
            path: '/settings',
            element: <SettingsLayout />,
            children: [
              { index: true, element: <Navigate to="profile" replace /> },
              { path: 'profile', element: <ProfilePage /> },
              ...plannedSettings.map((s) => ({
                path: s.path,
                element: <ComingSoon title={s.title} phase={4} planned={s.planned} />,
              })),
            ],
          },
        ],
      },
    ],
  },
  { path: '*', element: <NotFoundPage /> },
]);
