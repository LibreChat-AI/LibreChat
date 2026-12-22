jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  createChatRunFileBindings: jest.fn((options) => options),
}));

jest.mock('./Code/process', () => ({
  processCodeOutput: jest.fn(),
  runPreviewFinalize: jest.fn(),
}));
jest.mock('./retention', () => ({ getRetentionExpiry: jest.fn() }));

const { processCodeOutput } = require('./Code/process');
const { createRunFileBindings } = require('./runFiles');
const { getRetentionExpiry } = require('./retention');
const provision = require('./provision');

/** Paths of the values that are missing, such as `provisioning.updateFile`. */
function findMissing(value, path = []) {
  if (value == null) {
    return [path.join('.')];
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) {
    return [];
  }
  return Object.entries(value).flatMap(([key, entry]) => findMissing(entry, [...path, key]));
}

describe('createRunFileBindings', () => {
  const run = {
    req: { user: { id: 'user-1', tenantId: 'tenant-1' } },
    contexts: new Map(),
    createdAt: 1,
    loadFiles: async () => [],
    filterFiles: async ({ files }) => files,
    requestFiles: [],
    getInputs: () => [],
    artifactPromises: [],
    emitAttachment: () => {},
  };

  it('hands over every service of the app', () => {
    const options = createRunFileBindings(run);

    expect(findMissing(options)).toEqual([]);
    expect(options).toMatchObject(run);
    expect(options.filterFiles).toBe(run.filterFiles);
    expect(options.provisioning.provisionToCodeEnv).toBe(provision.provisionToCodeEnv);
    expect(options.provisioning.provisionToVectorDB).toBe(provision.provisionToVectorDB);
  });

  it('saves published files with the deadline of its own run', async () => {
    const deadline = { expiredAt: new Date('2030-01-01T00:00:00.000Z') };
    getRetentionExpiry.mockResolvedValueOnce(deadline);

    await createRunFileBindings(run).processCodeOutput({ req: run.req, id: 'file-1' });

    const [{ getExpiry, ...input }] = processCodeOutput.mock.calls[0];
    expect(input).toEqual({ req: run.req, id: 'file-1' });
    await expect(getExpiry()).resolves.toBe(deadline);
    expect(getRetentionExpiry).toHaveBeenCalledWith(run.req);
  });
});
