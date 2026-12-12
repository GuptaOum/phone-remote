/**
 * Packs the encrypted helper into the one file the plugin ships:
 * plugin/worker/phone-remote.mjs. No dependencies to install, so users run
 * exactly what was tested. Build and commit it after changing anything in
 * agent/, server/src or client/src/e2e:
 *
 *   (cd server && npm ci)  &&  (cd agent && npm ci && npm run build)
 */
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));

/**
 * The bundle takes the server's packages from whatever is installed, so an old
 * server/node_modules would ship code nobody tested. Stop unless it matches the
 * lockfile.
 */
const { packages } = JSON.parse(await readFile(here('../server/package-lock.json'), 'utf8'));
const stale = [];
for (const [path, wanted] of Object.entries(packages)) {
  if (!path || wanted.dev || wanted.optional) continue;
  const found = await readFile(here(`../server/${path}/package.json`), 'utf8')
    .then((text) => JSON.parse(text).version, () => 'nothing');
  if (found !== wanted.version) stale.push(`${path.replace(/.*node_modules\//, '')} ${wanted.version} (have ${found})`);
}
if (stale.length) {
  console.error(`server/node_modules does not match its lockfile, for example ${stale.slice(0, 3).join(', ')}.\nRun "npm ci" in server/, then build again.`);
  process.exit(1);
}

/**
 * In the repo the helper loads the server's code and packages at run time,
 * through createRequire. A bundle needs plain requires it can follow.
 */
const helper = {
  name: 'helper',
  setup(b) {
    b.onLoad({ filter: /[\\/]agent[\\/](index|phones)\.mjs$/ }, async ({ path }) => ({
      contents: (await readFile(path, 'utf8'))
        .replace(/^const require = createRequire\(.*\r?\n/m, '')
        .replaceAll("require('./src/", "require('../server/src/"),
      loader: 'js',
      resolveDir: dirname(path),
    }));
    b.onResolve({ filter: /^sharp$/ }, () => ({ path: here('./sharp-lite.cjs') }));
    // The server's database, sockets and sign-in checks: the helper puts its own
    // in their place (mcpDeps.use), so none of them belong in the file.
    b.onResolve({ filter: /^(\.\/db|\.\/signaling|\.\.\/middleware\/auth)$/ }, ({ path, importer }) => (
      importer.endsWith('mcpDeps.js') ? { path, namespace: 'unused' } : undefined
    ));
    b.onLoad({ filter: /.*/, namespace: 'unused' }, () => ({ contents: '' }));
  },
};

await build({
  entryPoints: [here('./index.mjs')],
  outfile: here('../plugin/worker/phone-remote.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  nodePaths: [here('./node_modules'), here('../server/node_modules')],
  // A build output, not something to read or review: the source is in agent/,
  // server/src and client/src/e2e.
  minify: true,
  legalComments: 'eof',
  banner: { js: "import { createRequire as bundleRequire } from 'node:module';\nconst require = bundleRequire(import.meta.url);" },
  plugins: [helper],
  logLevel: 'info',
});
