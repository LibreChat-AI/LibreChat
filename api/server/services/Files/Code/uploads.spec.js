jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  createProvisionService: jest.fn(() => ({ digestFile: jest.fn() })),
}));

const { createProvisionService } = require('@librechat/api');
const { getSkillToolDeps } = require('~/server/services/Endpoints/agents/skillDeps');
const { digestFile } = require('~/server/services/Files/provision');
const { getUploadRegistry } = require('./uploads');

describe('getUploadRegistry', () => {
  it('counts skill uploads and provisioned files against one registry', () => {
    digestFile({});

    const registry = getUploadRegistry();
    expect(registry.scopes).toBeInstanceOf(Map);
    expect(getSkillToolDeps().uploadRegistry).toBe(registry);
    expect({ ...getSkillToolDeps() }.uploadRegistry).toBe(registry);
    expect(createProvisionService.mock.calls[0][0].uploadRegistry).toBe(registry);
  });
});
