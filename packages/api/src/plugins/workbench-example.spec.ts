import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { execFile } from 'child_process';
import { loadPluginsFromDirectory } from './deployment';

const exampleDirectory = path.resolve(__dirname, '../../../../examples/agent-plugins');
const exampleName = 'local-agent-workbench';

describe('local workbench example', () => {
  it('loads the actual manifest, Skill and local stdio server with no diagnostics', async () => {
    const projectRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'workbench-example-'));
    try {
      const registry = await loadPluginsFromDirectory(exampleDirectory, {
        projectRoot,
        env: {},
      });
      const example = registry.list().find((plugin) => plugin.manifest.name === exampleName);
      expect(example?.diagnostics).toEqual([]);
      expect(registry.skills().map((skill) => skill.name)).toContain('local-workbench');
      expect(registry.mcpServers()['local-workbench']).toMatchObject({
        type: 'stdio',
        command: 'node',
        args: [path.join(exampleDirectory, exampleName, 'server.mjs')],
        cwd: path.join(exampleDirectory, exampleName),
      });
    } finally {
      await fs.promises.rm(projectRoot, { recursive: true, force: true });
    }
  });

  it('runs the example contract, view and actual MCP transport tests', async () => {
    await expect(
      promisify(execFile)(
        process.execPath,
        ['--test', path.join(exampleDirectory, exampleName, 'workbench.test.mjs')],
        { timeout: 30_000 },
      ),
    ).resolves.toMatchObject({ stdout: expect.stringContaining('fail 0') });
  }, 35_000);
});
