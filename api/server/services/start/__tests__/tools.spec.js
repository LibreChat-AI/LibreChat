const fs = require('fs');
const os = require('os');
const path = require('path');
const { listAvailableTools } = require('@librechat/api');
const manifest = require('~/app/clients/tools/manifest.json');
const { loadAndFormatTools } = require('../tools');

describe('loadAndFormatTools', () => {
  let directory;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'librechat-tools-'));
    const toolPath = require.resolve('@librechat/agents/langchain/tools');
    fs.writeFileSync(
      path.join(directory, 'Example.js'),
      `const { Tool } = require(${JSON.stringify(toolPath)});
      module.exports = class extends Tool {
        constructor() {
          super();
          this.name = 'example';
          this.description = 'Example tool';
        }
        async _call() { return 'example'; }
      };`,
    );
    for (const file of ['Example.spec.js', 'Example.test.js']) {
      fs.writeFileSync(
        path.join(directory, file),
        `require('fs').writeFileSync(${JSON.stringify(path.join(directory, `${file}.loaded`))}, 'loaded');
        throw new Error('Test module must not execute during tool discovery');`,
      );
    }
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('exposes the approval-only session tool in the same catalog cache used when saving agents', () => {
    const toolDefinitions = loadAndFormatTools({ directory });
    expect(toolDefinitions.send_message.function.parameters).toMatchObject({
      required: ['conversation_id', 'text'],
    });
    expect(listAvailableTools({ manifest, toolkits: [], toolDefinitions })).toContainEqual(
      expect.objectContaining({ pluginKey: 'send_message' }),
    );
    expect(
      loadAndFormatTools({ directory, adminFilter: ['send_message'] }).send_message,
    ).toBeUndefined();
    expect(
      loadAndFormatTools({ directory, adminIncluded: ['calculator'] }).send_message,
    ).toBeUndefined();
  });

  it.each([
    { adminIncluded: [] },
    { adminIncluded: ['Example.js', 'Example.spec.js', 'Example.test.js'] },
  ])(
    'skips test modules before execution with includedTools=$adminIncluded',
    ({ adminIncluded }) => {
      const tools = loadAndFormatTools({ directory, adminIncluded });

      expect(tools.example.function.name).toBe('example');
      expect(fs.existsSync(path.join(directory, 'Example.spec.js.loaded'))).toBe(false);
      expect(fs.existsSync(path.join(directory, 'Example.test.js.loaded'))).toBe(false);
    },
  );
});
