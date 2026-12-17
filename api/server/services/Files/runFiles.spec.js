jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  createChatRunFileBindings: jest.fn((options) => options),
}));

const { createRunFileBindings } = require('./runFiles');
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
    requestFiles: [],
    getInputs: () => [],
    artifactPromises: [],
    emitAttachment: () => {},
  };

  it('hands over every service of the app', () => {
    const options = createRunFileBindings(run);

    expect(findMissing(options)).toEqual([]);
    expect(options).toMatchObject(run);
    expect(options.provisioning.provisionToCodeEnv).toBe(provision.provisionToCodeEnv);
    expect(options.provisioning.provisionToVectorDB).toBe(provision.provisionToVectorDB);
  });
});
