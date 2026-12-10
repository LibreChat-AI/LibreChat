import type { FiltersConfig } from 'librechat-data-provider';
import type { AgentContentCheckInput } from './content';
import {
  UninspectableFileError,
  ContentTraversalLimitError,
  resolveCanonicalFileReferences,
} from '~/protection';
import { checkAgentContent } from './content';

jest.mock('~/protection', () => {
  const actual = jest.requireActual('~/protection');
  return {
    ...actual,
    resolveCanonicalFileReferences: jest.fn(actual.resolveCanonicalFileReferences),
  };
});

const resolveMock = jest.mocked(resolveCanonicalFileReferences);

const filters = {
  files: { pii: { uninspectable: 'block', fields: ['content'] } },
} as unknown as FiltersConfig;

/** Saved agents carry tool resources the content input type does not declare. */
const agentWithFile = { name: 'Agent', tool_resources: { file_search: { file_ids: ['file-1'] } } };

function input(): AgentContentCheckInput {
  return {
    filters,
    user: { id: 'user-1' },
    agentData: agentWithFile,
    getFiles: jest.fn().mockResolvedValue([]),
  };
}

describe('checkAgentContent file-reference refusals', () => {
  afterEach(() => {
    resolveMock.mockClear();
  });

  it('refuses an unresolved file reference through the real UninspectableFileError', async () => {
    const result = await checkAgentContent(input());

    expect(result).toEqual({
      ok: false,
      error: {
        code: 'content_filter_uninspectable',
        details: new UninspectableFileError('content').body,
      },
    });
  });

  it('refuses when the lookup raises UninspectableFileError', async () => {
    const error = new UninspectableFileError('content');
    resolveMock.mockRejectedValueOnce(error);

    const result = await checkAgentContent(input());

    expect(result).toEqual({
      ok: false,
      error: { code: 'content_filter_uninspectable', details: error.body },
    });
  });

  it('refuses when the lookup raises ContentTraversalLimitError', async () => {
    const error = new ContentTraversalLimitError();
    resolveMock.mockRejectedValueOnce(error);

    const result = await checkAgentContent(input());

    expect(result).toEqual({
      ok: false,
      error: { code: 'content_filter_uninspectable', details: error.body },
    });
  });

  it('propagates a plain 400 error instead of sending its body as a refusal', async () => {
    const error = { statusCode: 400, body: { error: 'internal', message: 'secret detail' } };
    resolveMock.mockRejectedValueOnce(error);

    await expect(checkAgentContent(input())).rejects.toBe(error);
  });
});
