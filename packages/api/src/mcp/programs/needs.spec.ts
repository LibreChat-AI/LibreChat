import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { logger } from '@librechat/data-schemas';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { MCPOptions } from 'librechat-data-provider';
import { readAddedFolders, reportProgramNeeds } from './needs';

const folder = realpathSync(mkdtempSync(join(tmpdir(), 'needs-'))).replace(/\\/g, '/');
writeFileSync(join(folder, 'server.js'), '');
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const program = (...args: string[]): MCPOptions => ({ type: 'stdio', command: 'node', args });

describe('what a program needs from the LibreChat container', () => {
  let info: jest.SpyInstance;
  beforeEach(() => {
    info = jest.spyOn(logger, 'info').mockImplementation(() => logger);
  });

  it('is said with the names of the servers alone', () => {
    process.env.NEEDS_URL = 'postgres://user:secret@vectordb:5432/db';
    reportProgramNeeds(
      {
        file: program(`${folder}/server.js`),
        option: program(`--root=${folder}`),
        address: program('${NEEDS_URL}'),
        both: program(folder, 'http://localhost:3080/api'),
        fine: program('-y', '@scope/server', 'https://example.com', 'http://host.docker.internal'),
        gone: program(`${folder}/missing.js`),
        remote: { type: 'streamable-http', url: 'http://neighbour/mcp' },
      },
      undefined,
      [folder],
    );
    delete process.env.NEEDS_URL;
    expect(info).toHaveBeenCalledTimes(1);
    const [[text]] = info.mock.calls;
    expect(text).toMatch(
      /: file \(a folder\), option \(a folder\), address \(an address\), both \(a folder and an address\)$/,
    );
    expect(text).not.toContain('secret');
  });

  it('is not looked for outside of a container', () => {
    reportProgramNeeds({ address: program('http://localhost') }, undefined, undefined);
    expect(info).not.toHaveBeenCalled();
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
