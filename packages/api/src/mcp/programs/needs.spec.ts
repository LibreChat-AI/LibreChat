import { join } from 'node:path';
import { tmpdir } from 'node:os';
import cluster from 'node:cluster';
import { logger } from '@librechat/data-schemas';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { MCPOptions } from 'librechat-data-provider';
import { readAddedFolders, reportProgramNeeds } from './needs';

const folder = realpathSync(mkdtempSync(join(tmpdir(), 'needs-'))).replace(/\\/g, '/');
writeFileSync(join(folder, 'server.js'), '');
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const program = (...args: string[]): MCPOptions => ({ type: 'stdio', command: 'node', args });

const env = { MCP_PROGRAMS: 'undecided' };
const service = 'program service';

describe('what a program needs from the LibreChat container', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
  });
  afterEach(() => jest.restoreAllMocks());

  const servers = {
    file: program(`${folder}/server.js`),
    option: program(`--root=${folder}`),
    address: program('${NEEDS_URL}'),
    both: program(folder, 'http://localhost:3080/api'),
    fine: program('-y', '@scope/server', 'https://example.com', 'http://host.docker.internal'),
    gone: program(`${folder}/missing.js`),
    remote: { type: 'streamable-http', url: 'http://neighbour/mcp' } as const,
  };

  it('is one line for each server, with what to do before the service is the default', () => {
    process.env.NEEDS_URL = 'postgres://user:secret@vectordb:5432/db';
    reportProgramNeeds({ servers, folders: [folder], env });
    delete process.env.NEEDS_URL;
    const lines = warn.mock.calls.map(([line]) => String(line));
    expect(lines.map((line) => /of "(\w+)" uses (.*?) of the/.exec(line)?.slice(1))).toEqual([
      ['file', 'a folder'],
      ['option', 'a folder'],
      ['address', 'an address'],
      ['both', 'a folder and an address'],
    ]);
    for (const line of lines) {
      expect(line).toMatch(/by default\. Before that, .*`mcp-programs`.*MCP_PROGRAMS=0/);
      expect(line).not.toContain('\n');
      expect(line).not.toContain('secret');
    }
  });

  it('is said while the service is on, without the default to come', () => {
    reportProgramNeeds({ servers: { file: servers.file }, place: service, folders: [folder] });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('If it does not work in the program service, add');
    expect(warn.mock.calls[0][0]).not.toContain('by default');
  });

  it.each([
    ['somebody has decided', { env: { MCP_PROGRAMS: '0' } }],
    ['these are not the Compose files', { env: {} }],
    ['the agent host runs the programs and says it', { env, place: 'agent host' }],
    ['this is not a container', { env, folders: undefined }],
  ])('is not said where %s', (_why, given) => {
    reportProgramNeeds({ servers, folders: [folder], ...given });
    expect(warn).not.toHaveBeenCalled();
  });

  it('is said by one worker of a cluster', () => {
    const worker = cluster.worker;
    for (const id of [1, 2, 3]) {
      Object.defineProperty(cluster, 'worker', { value: { id }, configurable: true });
      reportProgramNeeds({ servers: { file: servers.file }, folders: [folder], env });
    }
    Object.defineProperty(cluster, 'worker', { value: worker, configurable: true });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('starts from the folders that were added to it', () => {
    const file = join(folder, 'mountinfo');
    const mounts = (type: string) =>
      writeFileSync(
        file,
        [
          `1 0 0:50 / / rw - ${type} overlay rw`,
          '2 1 0:51 / /proc rw - proc proc rw',
          '3 1 8:1 /data /app/uploads rw,relatime master:1 - ext4 /dev/sda1 rw',
          '4 1 8:1 /hosts /etc/hosts rw - ext4 /dev/sda1 rw',
        ].join('\n'),
      );
    mounts('overlay');
    expect(readAddedFolders(file)).toEqual(['/app/uploads', '/etc/hosts']);
    mounts('ext4');
    expect(readAddedFolders(file)).toBeUndefined();
    expect(readAddedFolders(join(folder, 'none'))).toBeUndefined();
  });
});
