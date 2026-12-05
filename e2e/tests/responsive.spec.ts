import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import {
  addMember,
  createChannel,
  createDocument,
  createOrg,
  createProject,
  createTask,
  defaultWorkspaceId,
  signUp,
  type Org,
} from '../support/seed';

/**
 * Responsive checks: the main screens at phone, tablet and desktop widths. Each must fit the
 * screen (no sideways scrolling of the whole page), show its main content, and offer a way to
 * navigate. (Wide tables and the board scroll inside their own frame; the PAGE must not.)
 */
const SIZES = [
  { name: 'phone', width: 360, height: 740 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'desktop', width: 1280, height: 800 },
] as const;

interface Screen {
  name: string;
  path: (org: Org, ids: Ids) => string;
  /** Something that is only there once the screen has really loaded its data. */
  ready: (page: Page) => ReturnType<Page['locator']>;
}
interface Ids {
  project: string;
  document: string;
  channel: string;
  task: string;
}

const SCREENS: Screen[] = [
  {
    name: 'dashboard',
    path: (o) => `/o/${o.slug}/dashboard`,
    ready: (p) => p.getByRole('heading', { level: 1 }).first(),
  },
  {
    name: 'projects',
    path: (o) => `/o/${o.slug}/projects`,
    ready: (p) => p.getByText('Responsive project').first(),
  },
  {
    name: 'board',
    path: (o, i) => `/o/${o.slug}/projects/${i.project}/board`,
    ready: (p) => p.getByRole('region', { name: 'Backlog column' }),
  },
  {
    name: 'task panel',
    path: (o, i) => `/o/${o.slug}/projects/${i.project}/board?task=${i.task}`,
    ready: (p) =>
      p.getByRole('dialog', {
        name: 'A task with a fairly long title that has to wrap on small screens',
      }),
  },
  {
    name: 'list',
    path: (o, i) => `/o/${o.slug}/projects/${i.project}/list`,
    ready: (p) => p.getByText('A task with a fairly long title').first(),
  },
  {
    name: 'project overview',
    path: (o, i) => `/o/${o.slug}/projects/${i.project}/overview`,
    ready: (p) => p.getByRole('button', { name: 'Check risks' }),
  },
  {
    name: 'documents',
    path: (o) => `/o/${o.slug}/documents`,
    ready: (p) => p.getByText('Responsive document').first(),
  },
  {
    name: 'document',
    path: (o, i) => `/o/${o.slug}/documents/${i.document}`,
    ready: (p) => p.locator('.ProseMirror'),
  },
  {
    name: 'messages',
    path: (o, i) => `/o/${o.slug}/messages/${i.channel}`,
    ready: (p) => p.getByPlaceholder(/Message #responsive/),
  },
  {
    name: 'sprints',
    path: (o) => `/o/${o.slug}/sprints`,
    ready: (p) => p.getByRole('heading', { name: 'Sprints' }).first(),
  },
  {
    name: 'analytics',
    path: (o) => `/o/${o.slug}/analytics`,
    ready: (p) => p.getByText('Total tasks', { exact: true }),
  },
  {
    name: 'automations',
    path: (o) => `/o/${o.slug}/automations`,
    ready: (p) => p.getByRole('heading', { name: 'Automations' }).first(),
  },
  {
    name: 'notifications',
    path: (o) => `/o/${o.slug}/notifications`,
    ready: (p) => p.getByRole('heading', { name: 'Notifications' }).first(),
  },
  {
    name: 'members',
    path: (o) => `/o/${o.slug}/settings/members`,
    ready: (p) => p.getByText('Invite someone'),
  },
  {
    name: 'profile',
    path: (o) => `/o/${o.slug}/settings/profile`,
    ready: (p) => p.getByLabel('Full name'),
  },
];

let ctx: BrowserContext;
let org: Org;
let ids: Ids;

test.beforeAll(async ({ browser }) => {
  ctx = await browser.newContext();
  const owner = await signUp(ctx, 'responsive');
  const teammate = await signUp(await browser.newContext(), 'mate');
  org = await createOrg(owner, 'Responsive');
  await addMember(owner, org, teammate, 'MEMBER');
  const project = await createProject(owner, org, 'Responsive project');
  const task = await createTask(
    owner,
    org,
    project.id,
    'A task with a fairly long title that has to wrap on small screens',
  );
  for (const t of ['Backlog item', 'Another item']) await createTask(owner, org, project.id, t);
  const document = await createDocument(owner, org, 'Responsive document');
  const channel = await createChannel(owner, org, 'responsive', 'PUBLIC');
  await defaultWorkspaceId(owner, org);
  ids = { project: project.id, document: document.id, channel: channel.id, task: task.id };
});
test.afterAll(async () => {
  await ctx.close();
});

for (const size of SIZES) {
  test.describe(`${size.name} (${size.width}px)`, () => {
    for (const screen of SCREENS) {
      test(`${screen.name} fits the screen`, async () => {
        const page = await ctx.newPage();
        try {
          await page.setViewportSize({ width: size.width, height: size.height });
          await page.goto(screen.path(org, ids));
          await expect(screen.ready(page)).toBeVisible();

          // let panels finish sliding in before measuring
          await page.evaluate(() =>
            Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))),
          );

          // the page itself never scrolls sideways (the message names the widest culprits)
          const overflow = await page.evaluate(() => {
            const width = document.documentElement.clientWidth;
            const culprits = [...document.querySelectorAll<HTMLElement>('body *')]
              .filter((el) => el.getBoundingClientRect().right > width + 0.5)
              .filter(
                (el) => !el.closest('[data-allow-overflow], .overflow-x-auto, .overflow-auto'),
              )
              .slice(0, 5)
              .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 80)}`);
            return {
              page: document.documentElement.scrollWidth - width,
              body: document.body.scrollWidth - document.body.clientWidth,
              culprits,
            };
          });
          expect(overflow, 'horizontal overflow in pixels').toEqual({
            page: 0,
            body: 0,
            culprits: [],
          });

          // a way to move around is always there: the sidebar on wide screens, the menu button on narrow ones
          if (screen.name !== 'task panel') {
            const nav =
              size.width >= 1024
                ? page.getByRole('navigation').first()
                : page.getByRole('button', { name: 'Open navigation menu' });
            await expect(nav).toBeVisible();
          }
          if (screen.name !== 'task panel') {
            await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible();
          }
        } finally {
          await page.close();
        }
      });
    }
  });
}

test('on a phone the navigation menu opens and leads to another screen', async () => {
  const page = await ctx.newPage();
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto(`/o/${org.slug}/dashboard`);
  await page.getByRole('button', { name: 'Open navigation menu' }).click();
  await page.getByRole('link', { name: 'Projects' }).click();
  await expect(page).toHaveURL(/\/projects$/);
  await expect(page.getByRole('button', { name: 'Open navigation menu' })).toBeVisible();
  await page.close();
});
