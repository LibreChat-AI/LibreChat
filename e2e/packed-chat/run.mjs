import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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
    'transport.ts',
    'host.spec.ts',
    'server.mjs',
    'playwright.config.ts',
    'tsconfig.json',
    'vite.config.mjs',
    'types.cts',
  ]) {
    await cp(join(source, name), join(root, name));
  }
  const file = await findTarball(tarballs);
  const prior = previous ? await findTarball(resolve(previous), true) : undefined;
  const extracted = spawnSync('tar', ['-xOf', file, 'package/package.json'], { encoding: 'utf8' });
  if (extracted.status !== 0) throw new Error(extracted.stderr);
  const manifest = JSON.parse(extracted.stdout);
  if (manifest.name !== name) throw new Error(`Unexpected package in ${file}`);
  const dependencies = Object.fromEntries(
    Object.entries(manifest.peerDependencies).filter(
      ([peer]) => !manifest.peerDependenciesMeta?.[peer]?.optional,
    ),
  );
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
    jotai: process.env.FIXTURE_JOTAI ?? '2.9.2',
    'styled-components': '6.7.0',
  });
  await writeFile(
    join(root, '.yarnrc.yml'),
    'nodeLinker: node-modules\nnpmRegistryServer: https://registry.npmjs.org\n',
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
        vite: '7.3.8',
      },
    }),
  );
  const yarn = ['--yes', '--package=@yarnpkg/cli-dist@4.14.1', '--', 'yarn'];
  run('npx', ...yarn, 'install');
  if (prior) {
    await cp(file, join(root, basename(file)));
    run('npx', ...yarn, 'add', `${name}@file:./${basename(file)}`);
  }
  const installed = join(root, 'node_modules', name);
  if ((await realpath(installed)) !== installed)
    throw new Error(`${name} is not installed from a tarball`);
  for (const name of [
    '@librechat/client',
    'librechat-data-provider',
    'tailwindcss',
    'react-dnd',
    'react-dnd-html5-backend',
    '@tanstack/react-query',
  ]) {
    if (await realpath(join(root, 'node_modules', name)).catch(() => null)) {
      throw new Error(`Unexpected external package ${name}`);
    }
  }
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
  const versions = {};
  for (const peer of Object.keys(manifest.peerDependencies)) {
    if (!dependencies[peer]) continue;
    const data = await readFile(join(root, 'node_modules', peer, 'package.json'), 'utf8');
    versions[peer] = JSON.parse(data).version;
  }
  console.log('Fixture toolchain:', process.version, 'Yarn 4.14.1, TypeScript 6.0.3, Vite 7.3.8');
  console.log('Resolved peers:', JSON.stringify(versions));
  run('npx', ...yarn, 'build');
  run('npx', ...yarn, 'test');
} finally {
  await rm(root, { recursive: true, force: true });
}
