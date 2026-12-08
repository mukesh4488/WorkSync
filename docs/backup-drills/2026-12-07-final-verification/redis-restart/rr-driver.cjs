// Host side: drives the production stack through its public HTTP interface (the web container, as a browser's
// requests would arrive). Usage: node rr-driver.cjs <command> [args]; state in $RR_STATE (a JSON file).
//   register              two users and an organization
//   bootstrap <toolJson>  project, GitHub-merge setting, an automation (task created → comment)
//   batch <label> <n>     n tasks (each triggers the automation), each assigned to the developer (a notification),
//                         each with a signed GitHub "pull request merged" delivery that mentions the task
const fs = require('node:fs');
const { createHmac, randomUUID } = require('node:crypto');
const BASE = process.env.RR_BASE;
const STATE = process.env.RR_STATE;
const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {};
const save = () => fs.writeFileSync(STATE, JSON.stringify(state, null, 2), { mode: 0o600 });
const jars = {};
async function call(who, method, path, body, headers = {}) {
  const jar = (jars[who] ??= {});
  const res = await fetch(BASE + '/api/v1' + path, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-requested-with': 'worksync',
      cookie: Object.entries(jar)
        .map(([k, v]) => `${k}=${v}`)
        .join('; '),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    jar[pair.slice(0, i)] = pair.slice(i + 1);
  }
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  if (!res.ok && !(path.startsWith('/webhooks') && res.status === 202)) {
    throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 200)}`);
  }
  return json;
}
const PASSWORD = 'Str0ng-Passw0rd-for-the-drill!';
async function main() {
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === 'register') {
    const owner = await call('owner', 'POST', '/auth/register', {
      name: 'Olivia',
      email: 'olivia@example.com',
      password: PASSWORD,
    });
    const dev = await call('dev', 'POST', '/auth/register', {
      name: 'Dev',
      email: 'dev@example.com',
      password: PASSWORD,
    });
    const org = await call('owner', 'POST', '/organizations', { name: 'Restart Drill' });
    Object.assign(state, {
      ownerEmail: 'olivia@example.com',
      devEmail: 'dev@example.com',
      ownerId: owner.user.id,
      devId: dev.user.id,
      orgId: org.organization.id,
    });
  } else if (cmd === 'bootstrap') {
    const tool = JSON.parse(fs.readFileSync(a, 'utf8'));
    Object.assign(state, tool);
    await call('owner', 'POST', '/auth/login', { email: state.ownerEmail, password: PASSWORD });
    const project = await call('owner', 'POST', `/organizations/${state.orgId}/projects`, {
      workspaceId: state.workspaceId,
      name: 'Restart Drill',
    });
    state.projectId = project.project.id;
    await call('owner', 'PATCH', `/organizations/${state.orgId}/projects/${state.projectId}`, {
      githubMergeCompletes: true,
    });
    const wf = await call('owner', 'POST', `/organizations/${state.orgId}/workflows`, {
      name: 'Drill automation',
      workspaceId: state.workspaceId,
      trigger: { type: 'task.created' },
      conditions: [],
      actions: [{ type: 'task.add_comment', text: 'automation ran' }],
    });
    state.workflowId = wf.workflow.id;
    // workflows are created switched off: enable it, otherwise nothing is ever triggered
    await call(
      'owner',
      'POST',
      `/organizations/${state.orgId}/workflows/${state.workflowId}/enable`,
      {},
    );
    state.expected = { tasks: 0, notifications: 0, githubEvents: 0 };
  } else if (cmd === 'batch') {
    const n = Number(b);
    await call('owner', 'POST', '/auth/login', { email: state.ownerEmail, password: PASSWORD });
    for (let i = 1; i <= n; i++) {
      const t = await call(
        'owner',
        'POST',
        `/organizations/${state.orgId}/projects/${state.projectId}/tasks`,
        { title: `${a} task ${i}` },
      );
      const task = t.task;
      await call('owner', 'PUT', `/organizations/${state.orgId}/tasks/${task.id}/assignees`, {
        userIds: [state.devId],
      });
      const raw = JSON.stringify({
        action: 'closed',
        number: Math.floor(Math.random() * 1e6),
        pull_request: {
          number: 1,
          title: `${task.key}: ${a} ${i}`,
          html_url: `https://github.com/acme/restart-drill/pull/${randomUUID()}`,
          state: 'closed',
          merged: true,
          head: { ref: 'feature' },
        },
        repository: { id: 4242 },
      });
      raw.length;
      const sig = 'sha256=' + createHmac('sha256', state.secret).update(raw).digest('hex');
      await call('owner', 'POST', `/webhooks/github/${state.repoId}`, raw, {
        'x-github-event': 'pull_request',
        'x-github-delivery': randomUUID(),
        'x-hub-signature-256': sig,
      });
      state.expected.tasks++;
      state.expected.notifications++;
      state.expected.githubEvents++;
    }
  } else {
    throw new Error('unknown command');
  }
  save();
  console.log(JSON.stringify(state.expected ?? { ok: true }));
}
main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
