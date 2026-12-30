/**
 * Runs in LibreChat's container with LibreChat's own code, and has the program service start
 * programs. They say what they can reach: nothing of LibreChat, and nothing of each other.
 *
 * Usage: node ask-programs.cjs <round> <host:port that no program may reach>...
 * `GROUP` is the group that programs have to be in. `OPEN` lists, with commas, what they may reach.
 * `NO_POLICY=1` leaves out the network where a cluster does not enforce network policies.
 */
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { networkInterfaces } = require('node:os');
const { createRequire } = require('node:module');
const api = createRequire('/app/packages/api/package.json');
const { placePrograms } = require('/app/packages/api');
const { Client } = api('@modelcontextprotocol/client');

const { GROUP, OPEN, NO_POLICY, MCP_PROGRAMS_URL } = process.env;
const [, , round, ...neighbours] = process.argv;
const toTarget = (text) => {
  const [, host, port] = /^\[?(.+?)\]?:(\d+)$/.exec(text);
  return { host, port: Number(port) };
};
const programs = placePrograms(undefined);
assert.equal(programs?.place, 'program service');

async function start(
  serverName,
  { person, command = 'node', args = ['/test/probe.mjs'], env } = {},
) {
  const client = new Client({ name: 'test', version: '1' });
  const began = Date.now();
  await client.connect(
    programs.start({
      env,
      serverName,
      values: { signIn: {} },
      personal: person != null,
      server: { command, args },
      ...(person && { user: { id: person } }),
    }),
    { timeout: 120_000 },
  );
  const { tools } = await client.listTools();
  console.log(`${serverName}: ${tools.length} tools after ${Date.now() - began} ms`);
  const ask = async (name, given = {}) =>
    JSON.parse((await client.callTool({ name, arguments: given })).content[0].text);
  return { client, tools, ask };
}

async function main() {
  /** Stands for LibreChat's own port. */
  const web = createServer((_req, res) => res.end());
  await new Promise((resolve) => web.listen(3080, '0.0.0.0', resolve));
  const own = Object.values(networkInterfaces())
    .flat()
    .filter(({ family, internal }) => family === 'IPv4' && !internal)
    .map(({ address }) => ({ host: address, port: 3080 }));
  assert.ok(own.length > 0);

  const secret = { SECRET: 'of the first' };
  const first = await start('first', { env: secret });
  const second = await start('second');
  const ann = await start('personal', { person: 'ann', env: secret });
  const bob = await start('personal', { person: 'bob' });
  const all = [first, second, ann, bob];
  const [one, two, three, four] = await Promise.all(all.map(({ ask }) => ask('who')));

  for (const { rights, noNewRights, env, user, groups } of [one, two, three, four]) {
    assert.match(rights, /^0+$/);
    assert.equal(noNewRights, '1');
    assert.ok(user >= 10_000);
    if (GROUP) assert.ok(groups.includes(Number(GROUP)));
    const names = ['HOME', 'LOGNAME', 'PATH', 'SECRET', 'SHELL', 'TERM', 'TMPDIR', 'USER'];
    assert.deepEqual(
      Object.keys(env).filter((name) => !names.includes(name)),
      [],
    );
  }
  assert.equal(new Set([one, two, three, four].map(({ user }) => user)).size, 4);
  assert.equal(new Set([one, two, three, four].map(({ folder }) => folder)).size, 4);
  assert.equal(one.env.SECRET, 'of the first');

  /** Not each other, not the service, and not what belongs to LibreChat. */
  assert.deepEqual(await second.ask('others'), []);
  assert.deepEqual(await bob.ask('others'), []);
  assert.equal(await second.ask('list', { path: one.folder }), 'EACCES');
  assert.equal(await bob.ask('list', { path: three.folder }), 'EACCES');
  assert.equal(await bob.ask('list', { path: '/programs' }), 'EACCES');
  assert.equal(await bob.ask('write', { path: `${three.folder}/x` }), 'EACCES');
  assert.equal(await bob.ask('write', { path: `${four.folder}/x` }), 'written');
  assert.equal(await second.ask('write', { path: '/tmp/x' }), 'written');
  assert.equal(await second.ask('end', { pid: 1 }), 'EPERM');
  const [token, env, ...rest] = await second.ask('read', {
    paths: [
      '/run/mcp-programs-token/token',
      '/app/.env',
      '/app/librechat.yaml',
      '/run/mcp-programs-verifier/verifier',
      '/proc/1/environ',
      '/proc/1/mem',
      '/var/run/secrets/kubernetes.io/serviceaccount/token',
    ],
  });
  assert.deepEqual(
    [token, env, ...rest],
    ['ENOENT', 'ENOENT', 'ENOENT', 'EACCES', 'EACCES', 'EACCES', 'ENOENT'],
  );

  /** The socket answers nobody without a token, and stays the one of the service. */
  const isCompose = MCP_PROGRAMS_URL.startsWith('unix:');
  if (isCompose) {
    const socket = MCP_PROGRAMS_URL.slice('unix:'.length);
    assert.equal(await second.ask('service', { path: socket }), 401);
    assert.equal(await second.ask('write', { path: '/run/mcp-programs/x' }), 'EACCES');
  }

  /** No way back to LibreChat, and none to its neighbours. */
  const targets = [...own, ...neighbours.map(toTarget)];
  assert.ok(neighbours.length > 0);
  if (!NO_POLICY) {
    const reached = await second.ask('connect', { targets });
    assert.ok(!reached.includes('connected'), JSON.stringify([targets, reached]));
  }
  if (OPEN) {
    const open = OPEN.split(',').map(toTarget);
    const reached = await second.ask('connect', { targets: open });
    assert.ok(
      reached.every((answer) => answer === 'connected'),
      JSON.stringify([open, reached]),
    );
  }
  /** In a cluster names are no border, and there `npx` and `uvx` below show the way out. */
  if (isCompose) {
    const names = ['api', 'mongodb', 'redis', 'meilisearch', 'rag_api', 'vectordb', 'extraction'];
    const found = await second.ask('find', { names });
    assert.ok(!found.includes('found'), found.join());
    assert.deepEqual(
      await second.ask('connect', { targets: [{ host: 'registry.npmjs.org', port: 443 }] }),
      ['connected'],
    );
  }

  /** In its second round the shared folder is the same one with the same user. */
  if (round === '2')
    assert.equal(await first.ask('list', { path: `${one.folder}/kept` }), 'ENOTDIR');
  assert.equal(await first.ask('write', { path: `${one.folder}/kept` }), 'written');

  await second.ask('leave');
  await Promise.all(all.map(({ client }) => client.close()));

  const npx = await start('npx', {
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-everything@2.5.1'],
  });
  assert.ok(npx.tools.length > 5);
  const uvx = await start('uvx', { command: 'uvx', args: ['mcp-server-time==2026.12.25'] });
  assert.ok(uvx.tools.length > 0);
  await Promise.all([npx, uvx].map(({ client }) => client.close()));
  web.close();
}

/** All programs have one user, because somebody chose that. They still have no right and no token. */
async function askShared() {
  const first = await start('first');
  const { user, rights, noNewRights } = await first.ask('who');
  assert.deepEqual([user, noNewRights], [1000, '1']);
  assert.match(rights, /^0+$/);
  const paths = ['/run/mcp-programs-token/token', '/proc/1/environ'];
  assert.deepEqual(await first.ask('read', { paths }), ['ENOENT', 'EACCES']);
  await first.client.close();
}

(round === 'shared' ? askShared : main)().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
