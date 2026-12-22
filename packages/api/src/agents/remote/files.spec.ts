import type { TFile } from 'librechat-data-provider';
import type { RemoteRunFiles, RunFileInputs } from './ports';
import { createRemoteRunFileTurn } from './files';

const sharing = { subagents: { enabled: true, shareFiles: true } };
const owner = { userId: 'user-1', tenantId: 'tenant-1' };
const stored = {
  file_id: 'report',
  user: 'user-1',
  tenantId: 'tenant-1',
  filename: 'report.txt',
  text: 'The extracted text',
  expiredAt: '2026-01-01T00:00:00.000Z',
} as TFile;
const foreign = { ...stored, file_id: 'other', user: 'user-2' };
const elsewhere = { ...stored, file_id: 'elsewhere', tenantId: 'tenant-2' };

function createTurn({ agent = sharing, enabled = true, capabilities = ['subagents'] } = {}) {
  const close = jest.fn(async () => undefined);
  const bindings = { session: { close } } as unknown as RemoteRunFiles;
  const create = jest.fn((_run: RunFileInputs) => bindings);
  const loadFiles = jest.fn(async (ids: string[]) =>
    [stored, foreign, elsewhere].filter((file) => ids.includes(file.file_id)),
  );
  const filterFiles = jest.fn(async () => []);
  const req = {
    user: { id: 'user-1' },
    config: { endpoints: { agents: { capabilities, fileSharing: { enabled } } } },
  } as unknown as RunFileInputs['req'];
  const turn = createRemoteRunFileTurn({ agent, req, create, loadFiles, filterFiles });
  return { turn, req, create, close, bindings, loadFiles, filterFiles };
}

const run = () => ({
  contexts: new Map(),
  createdAt: 7,
  artifactPromises: [],
  emitAttachment: jest.fn(),
});

describe('createRemoteRunFileTurn', () => {
  it.each([
    ['the deployment', { enabled: false }],
    ['the deployment’s capabilities', { capabilities: [] }],
    ['the agent', { agent: { subagents: { enabled: true, shareFiles: false } } }],
  ])('shares nothing when %s leaves it off', (_name, options) => {
    expect(createTurn(options).turn).toBeUndefined();
  });

  it('gives the run its caller’s documents as admission read them, with their text', async () => {
    const { turn, req, create, bindings, loadFiles, filterFiles } = createTurn();
    const inputs = run();

    await turn?.getOwnedFiles(['report'], owner);
    turn?.selectFiles(['report']);
    expect(turn?.bind(inputs)).toBe(bindings);

    expect(loadFiles.mock.calls).toEqual([[['report']]]);
    const [given] = create.mock.calls[0];
    expect(given).toMatchObject({ req, loadFiles, filterFiles, requestFiles: [stored] });
    expect(given.contexts).toBe(inputs.contexts);
    expect(given.createdAt).toBe(7);
    expect(given.artifactPromises).toBe(inputs.artifactPromises);
    expect(given.emitAttachment).toBe(inputs.emitAttachment);
    expect(given.getInputs()).toEqual([stored]);
  });

  it('admits the caller’s own documents only, as any other run reads them', async () => {
    const { turn } = createTurn();

    const files = await turn?.getOwnedFiles(['report', 'other', 'elsewhere', 'deleted'], owner);

    expect(files).toHaveLength(1);
    expect(files?.[0]).toMatchObject({
      file_id: 'report',
      source: 'local',
      expiredAt: new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(files?.[0]).not.toHaveProperty('text');
    expect(() => turn?.selectFiles(['other'])).toThrow('did not read');
  });

  it('closes what it opened, and nothing for a run that ended before its files were bound', async () => {
    const { turn, close } = createTurn();

    await turn?.close();
    expect(close).not.toHaveBeenCalled();

    turn?.bind(run());
    await turn?.close();
    expect(close).toHaveBeenCalledTimes(1);
  });
});
