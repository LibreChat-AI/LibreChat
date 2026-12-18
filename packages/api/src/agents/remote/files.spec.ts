import type { TFile } from 'librechat-data-provider';
import type { RemoteRunFiles, RunFileInputs } from './ports';
import { createRemoteRunFileTurn } from './files';

const sharing = { subagents: { enabled: true, shareFiles: true } };
const stored = { file_id: 'report', user: 'user-1', filename: 'report.pdf' } as TFile;
const foreign = { file_id: 'other', user: 'user-2', filename: 'other.pdf' } as TFile;

function createTurn({ agent = sharing, enabled = true, capabilities = ['subagents'] } = {}) {
  const close = jest.fn(async () => undefined);
  const bindings = { session: { close } } as unknown as RemoteRunFiles;
  const create = jest.fn((_run: RunFileInputs) => bindings);
  const loadFiles = jest.fn(async (ids: string[]) =>
    [stored, foreign].filter((file) => ids.includes(file.file_id)),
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

  it('gives the run its caller’s documents, read again as theirs', async () => {
    const { turn, req, create, bindings, loadFiles, filterFiles } = createTurn();
    const inputs = run();

    await turn?.selectFiles(['report']);
    expect(turn?.bind(inputs)).toBe(bindings);

    expect(loadFiles).toHaveBeenCalledWith(['report']);
    const [given] = create.mock.calls[0];
    expect(given).toMatchObject({ req, loadFiles, filterFiles, requestFiles: [stored] });
    expect(given.contexts).toBe(inputs.contexts);
    expect(given.createdAt).toBe(7);
    expect(given.artifactPromises).toBe(inputs.artifactPromises);
    expect(given.emitAttachment).toBe(inputs.emitAttachment);
    expect(given.getInputs()).toEqual([stored]);
  });

  it.each([
    ['is somebody else’s', 'other'],
    ['is gone', 'deleted'],
  ])('refuses a document that %s by the time the run reads it', async (_name, id) => {
    const { turn } = createTurn();

    await expect(turn?.selectFiles(['report', id])).rejects.toMatchObject({
      status: 400,
      code: 'invalid_file_input',
    });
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
