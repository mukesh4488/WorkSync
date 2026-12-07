// Removes every package from node_modules that the given workspaces do not need at run time.
//
// Why: `npm ci --omit=dev --workspace=...` still installs packages that are reachable only through
// *optional peer* dependencies (the Prisma client lists `prisma`, the Prisma CLI, as one, which drags
// in TypeScript, a code editor, a local database server, ...) and packages that belong to another
// workspace (the website's React and Socket.IO client). None of that runs in the API, worker or
// collaboration images, so it is deleted here instead of being shipped.
//
// How: it follows the same rules npm uses to decide what a package needs -- `dependencies`,
// `optionalDependencies` and non-optional `peerDependencies` -- starting at each workspace's own
// manifest, resolving every name the way Node does (nearest node_modules, walking up). Whatever is
// not reached is deleted. It then refuses to finish if a package that must never be in a runtime
// image is still there.
//
//   node prune-node-modules.mjs <app root> <workspace directory>...
//   node prune-node-modules.mjs /app apps/api apps/collaboration

/* global console, process */
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

// Packages that must not exist in a runtime image. The build fails if one survives the prune.
const FORBIDDEN = [
  'prisma',
  '@prisma/config',
  '@prisma/dev',
  '@prisma/engines',
  '@prisma/studio-core',
  'typescript',
  'effect',
  'react',
  'react-dom',
  'socket.io-client',
  'engine.io-client',
];

const [root, ...workspaces] = process.argv.slice(2);
if (!root || workspaces.length === 0) {
  console.error('usage: node prune-node-modules.mjs <app root> <workspace directory>...');
  process.exit(2);
}
const appRoot = realpathSync(resolve(root));
const modulesDir = join(appRoot, 'node_modules');

const readManifest = (dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));

/** Finds `name` the way Node's resolver does, starting from the package directory `from`. */
function locate(name, from) {
  for (let dir = from; ; dir = dirname(dir)) {
    if (basename(dir) !== 'node_modules') {
      const candidate = join(dir, 'node_modules', name);
      if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate);
    }
    if (dirname(dir) === dir) return null;
  }
}

const keep = new Set();
const queue = workspaces.map((w) => realpathSync(join(appRoot, w)));
const missing = [];
while (queue.length > 0) {
  const dir = queue.pop();
  if (keep.has(dir)) continue;
  keep.add(dir);
  const manifest = readManifest(dir);
  // A workspace's own node_modules is not part of the image (only the root one is copied), so its
  // dependencies are looked up from the app root, exactly as they will be at run time.
  const origin = dir.startsWith(`${modulesDir}/`) ? dir : appRoot;
  const optionalPeers = new Set(
    Object.entries(manifest.peerDependenciesMeta ?? {})
      .filter(([, meta]) => meta?.optional)
      .map(([name]) => name),
  );
  const required = [
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}).filter((name) => !optionalPeers.has(name)),
  ];
  for (const name of [...required, ...Object.keys(manifest.optionalDependencies ?? {})]) {
    const found = locate(name, origin);
    if (found) queue.push(found);
    else if (required.includes(name)) missing.push(`${manifest.name} needs ${name}`);
  }
}
if (missing.length > 0) {
  console.error(`prune: required packages are not installed:\n  ${missing.join('\n  ')}`);
  process.exit(1);
}

let removed = 0;
function sweep(nodeModules) {
  for (const entry of readdirSync(nodeModules)) {
    const path = join(nodeModules, entry);
    if (entry.startsWith('.')) {
      // .bin links and npm's hidden lock file only point at what is being removed.
      rmSync(path, { recursive: true, force: true });
      continue;
    }
    const children = entry.startsWith('@') ? readdirSync(path).map((n) => join(path, n)) : [path];
    for (const child of children) {
      const real = existsSync(child) ? realpathSync(child) : null;
      if (real && keep.has(real)) {
        // A workspace link (node_modules/@worksync/api) points outside node_modules: do not descend.
        if (lstatSync(child).isSymbolicLink()) continue;
        if (existsSync(join(child, 'node_modules'))) sweep(join(child, 'node_modules'));
      } else {
        rmSync(child, { recursive: true, force: true });
        removed += 1;
      }
    }
    if (entry.startsWith('@') && readdirSync(path).length === 0) rmSync(path, { recursive: true });
  }
}
sweep(modulesDir);

const leftovers = FORBIDDEN.filter((name) => existsSync(join(modulesDir, name, 'package.json')));
if (leftovers.length > 0) {
  console.error(
    `prune: packages that must not be in a runtime image are still there: ${leftovers}`,
  );
  process.exit(1);
}
console.log(`prune: kept ${keep.size} packages, removed ${removed}`);
