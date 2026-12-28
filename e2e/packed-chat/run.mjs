import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { basename, join, resolve } from 'node:path';

const source = import.meta.dirname;
const tarballs = resolve(process.argv[2]);
const previous = process.argv[3];
const root = await mkdtemp(join(tmpdir(), 'librechat-packed-chat-'));
const name = '@librechat/chat';

function run(command, ...args) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
  if (result.status !== 0)
    throw new Error(`${command} ${args.join(' ')} failed`, { cause: result.error });
}

async function findTarball(directory, optional = false) {
  const files = await readdir(directory).catch((error) => {
    if (optional && error.code === 'ENOENT') return [];
    throw error;
  });
  const matches = files.filter((file) => /^librechat-chat-.*\.tgz$/.test(file));
  if (optional && matches.length === 0) return;
  if (matches.length !== 1) throw new Error(`Expected one chat tarball in ${directory}`);
  return join(directory, matches[0]);
}

try {
  for (const name of [
    'index.html',
    'main.tsx',
    'parity.tsx',
    'transport.ts',
    'embed.tsx',
    'host.spec.ts',
    'embed.spec.ts',
    'texts.ts',
    'server.mjs',
    'workspace.mjs',
    'playwright.config.ts',
    'tsconfig.json',
    'vite.config.mjs',
    'types.cts',
    'public.tsx',
    'query.tsx',
  ]) {
    await cp(join(source, name), join(root, name));
  }
  /* The gallery draws the package's own fixtures: the reference theme and the stored
     conversation its render tests use. */
  const fixtures = resolve(source, '../../packages/chat/src/__fixtures__');
  for (const name of ['theme.ts', 'gallery.json']) {
    await cp(join(fixtures, name), join(root, name));
  }
  const file = await findTarball(tarballs);
  const prior = previous ? await findTarball(resolve(previous), true) : undefined;
  const extracted = spawnSync('tar', ['-xOf', file, 'package/package.json'], { encoding: 'utf8' });
  if (extracted.status !== 0) throw new Error(extracted.stderr);
  const manifest = JSON.parse(extracted.stdout);
  if (manifest.name !== name) throw new Error(`Unexpected package in ${file}`);
  const optional = (peer) => manifest.peerDependenciesMeta?.[peer]?.optional === true;
  const declared = Object.keys(manifest.peerDependencies ?? {}).sort();
  const peers = declared.filter((peer) => !optional(peer));
  if (peers.join(',') !== 'react,react-dom') {
    throw new Error(`Expected only React peers, found ${peers.join(', ')}`);
  }
  /* What only the ClickHouse card needs. Most hosts never install it, so this one does not until
     everything else has been installed, imported and built. */
  const clickUI = '@clickhouse/click-ui';
  if (declared.filter(optional).join(',') !== clickUI) {
    throw new Error(`Expected ${clickUI} as the only optional peer, found ${declared.join(', ')}`);
  }
  const dependencies = {};
  if (prior) {
    await cp(prior, join(root, 'previous.tgz'));
    dependencies[name] = 'file:./previous.tgz';
  } else {
    await cp(file, join(root, basename(file)));
    dependencies[name] = `file:./${basename(file)}`;
  }
  Object.assign(dependencies, {
    react: '18.3.1',
    'react-dom': '18.3.1',
    jotai: '2.9.0',
    'styled-components': '6.7.0',
  });
  await writeFile(
    join(root, '.yarnrc.yml'),
    'nodeLinker: node-modules\nenableImmutableInstalls: false\nnpmRegistryServer: https://registry.npmjs.org\n',
  );
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'packed-chat-fixture',
      private: true,
      type: 'module',
      packageManager: 'yarn@4.14.1',
      scripts: { build: 'tsc --noEmit && vite build', test: 'playwright test' },
      dependencies,
      devDependencies: {
        '@playwright/test': '1.62.1',
        '@types/react': '18.3.28',
        '@types/react-dom': '18.3.7',
        typescript: '6.0.3',
        vite: '7.3.1',
      },
    }),
  );
  await writeFile(
    join(root, 'tsconfig.public.json'),
    JSON.stringify({
      extends: './tsconfig.json',
      include: ['public.tsx', 'types.cts'],
    }),
  );
  const yarn = ['--yes', '--package=@yarnpkg/cli-dist@4.14.1', '--', 'yarn'];
  run('npx', ...yarn, 'install');
  if (prior) {
    console.log(`Checking public API against previous tarball: ${basename(prior)}`);
    run('npx', ...yarn, 'tsc', '--noEmit', '-p', 'tsconfig.public.json');
    await cp(file, join(root, basename(file)));
    run('npx', ...yarn, 'add', `${name}@file:./${basename(file)}`);
  }
  const installed = join(root, 'node_modules', name);
  if ((await realpath(installed)) !== installed)
    throw new Error(`${name} is not installed from a tarball`);
  for (const name of ['@librechat/client', 'librechat-data-provider', 'tailwindcss', clickUI]) {
    if (await realpath(join(root, 'node_modules', name)).catch(() => null)) {
      throw new Error(`Unexpected external package ${name}`);
    }
  }
  const hostRequire = createRequire(join(root, 'package.json'));
  const chatRequire = createRequire(join(installed, 'package.json'));
  const hostJotai = hostRequire('jotai/package.json').version;
  const chatJotai = chatRequire('jotai/package.json').version;
  if (hostJotai !== '2.9.0' || chatJotai === hostJotai) {
    throw new Error(`Expected distinct Jotai versions, found host ${hostJotai}, chat ${chatJotai}`);
  }
  console.log('Jotai:', JSON.stringify({ host: hostJotai, chat: chatJotai }));
  const dist = join(installed, 'dist');
  for (const path of await readdir(dist, { recursive: true })) {
    if (!/\.(mjs|cjs|mts|cts)$/.test(path)) continue;
    const contents = await readFile(join(dist, path), 'utf8');
    if (
      /(?:from\s+|import\(|require\()["'](?:@librechat\/client|librechat-data-provider|src\/)/.test(
        contents,
      )
    ) {
      throw new Error(`Unresolved workspace import in ${path}`);
    }
  }
  /* A host that renders on a server, or tests without a DOM, imports the entries in plain Node. */
  for (const [path, target] of Object.entries(manifest.exports)) {
    if (!target.import || !target.require) continue;
    const entry = `${name}${path.slice(1)}`;
    console.log(`Importing ${entry} in Node`);
    run(process.execPath, '--input-type=module', '-e', `await import('${entry}')`);
    run(process.execPath, '--input-type=commonjs', '-e', `require('${entry}')`);
  }
  const versions = {};
  for (const peer of peers) {
    const data = await readFile(join(root, 'node_modules', peer, 'package.json'), 'utf8');
    versions[peer] = JSON.parse(data).version;
  }
  console.log('Fixture toolchain:', process.version, 'Yarn 4.14.1, TypeScript 6.0.3, Vite 7.3.1');
  console.log('Resolved peers:', JSON.stringify(versions));
  console.log(`Checking public API against candidate tarball: ${basename(file)}`);
  run('npx', ...yarn, 'build');
  console.log(`Building a host that draws the ClickHouse card with ${clickUI}`);
  await cp(join(source, 'clickhouse'), join(root, 'clickhouse'), { recursive: true });
  await writeFile(
    join(root, 'clickhouse/tsconfig.json'),
    JSON.stringify({ extends: '../tsconfig.json', include: ['main.tsx'] }),
  );
  const extra = [`${clickUI}@0.16.0`, 'dayjs@1.11.19', '@radix-ui/react-dialog@1.3.1'];
  run('npx', ...yarn, 'add', ...extra);
  run('npx', ...yarn, 'tsc', '-p', 'clickhouse');
  const page = ['--config', 'vite.config.mjs', '--base', '/clickhouse/', '--emptyOutDir'];
  run('npx', ...yarn, 'vite', 'build', 'clickhouse', '--outDir', '../dist/clickhouse', ...page);
  run('npx', ...yarn, 'test');
} finally {
  await rm(root, { recursive: true, force: true });
}
