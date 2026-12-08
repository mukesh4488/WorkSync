// Drill check, run on the host against a RESTORED stack's https address: logs in as a person who
// existed in the backup (their password hash came back from the database dump), reads their data and
// downloads a restored attachment, comparing its bytes with the expected SHA-256. Prints JSON, exits 1
// on any mismatch. Needs NODE_EXTRA_CA_CERTS=<the verification certificate> for the self-signed front.
//
//   BASE_URL=https://localhost:8444 EMAIL=... PASSWORD=... ORG_ID=... TASK_ID=... ATTACHMENT_ID=... \
//     EXPECTED_SHA256=... node verify-restored-app.mjs

/* global console, process, fetch, Buffer */
import { createHash } from 'node:crypto';

const { BASE_URL, EMAIL, PASSWORD, ORG_ID, TASK_ID, ATTACHMENT_ID, EXPECTED_SHA256 } = process.env;
const jar = new Map();
const headers = (extra = {}) => ({
  'X-Requested-With': 'worksync',
  'Content-Type': 'application/json',
  Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
  ...extra,
});
const remember = (res) => {
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(';');
    const at = pair.indexOf('=');
    jar.set(pair.slice(0, at), pair.slice(at + 1));
  }
};

const checks = {};
const login = await fetch(`${BASE_URL}/api/v1/auth/login`, {
  method: 'POST',
  headers: headers(),
  body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
});
remember(login);
checks.login = login.status;

const me = await fetch(`${BASE_URL}/api/v1/auth/me`, { headers: headers() });
const meBody = await me.json();
checks.me = { status: me.status, emailMatches: meBody.user?.email === EMAIL.toLowerCase() };

const orgs = await fetch(`${BASE_URL}/api/v1/organizations`, { headers: headers() });
const orgsBody = await orgs.json();
checks.organization = {
  status: orgs.status,
  found: (orgsBody.organizations ?? []).some((o) => o.id === ORG_ID),
};

const file = await fetch(
  `${BASE_URL}/api/v1/organizations/${ORG_ID}/tasks/${TASK_ID}/attachments/${ATTACHMENT_ID}/download`,
  { headers: headers() },
);
const bytes = Buffer.from(await file.arrayBuffer());
const sha256 = createHash('sha256').update(bytes).digest('hex');
checks.attachment = {
  status: file.status,
  bytes: bytes.length,
  sha256Matches: sha256 === EXPECTED_SHA256,
};

const ok =
  checks.login === 200 &&
  checks.me.status === 200 &&
  checks.me.emailMatches &&
  checks.organization.found &&
  checks.attachment.status === 200 &&
  checks.attachment.sha256Matches;
console.log(JSON.stringify({ ok, ...checks }, null, 2));
process.exit(ok ? 0 : 1);
