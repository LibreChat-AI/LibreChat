jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  createProvisionService: jest.fn(() => ({ digestFile: jest.fn() })),
}));

const { createProvisionService } = require('@librechat/api');
const { getSkillToolDeps } = require('~/server/services/Endpoints/agents/skillDeps');
const { digestFile } = require('~/server/services/Files/provision');
const { uploadRegistry } = require('./uploads');

describe('uploadRegistry', () => {
  it('counts skill uploads and provisioned files against one registry', () => {
    digestFile({});

    expect(uploadRegistry.scopes).toBeInstanceOf(Map);
    expect(getSkillToolDeps().uploadRegistry).toBe(uploadRegistry);
    expect(createProvisionService.mock.calls[0][0].uploadRegistry).toBe(uploadRegistry);
  });
});
