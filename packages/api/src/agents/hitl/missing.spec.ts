import { ContentTypes } from 'librechat-data-provider';
import type { TMessageContentParts } from 'librechat-data-provider';
import { AttachmentObjectNotFoundError } from '~/files/encode/utils';
import { endWithoutFile } from './missing';

describe('endWithoutFile', () => {
  const turn = (): TMessageContentParts[] => [
    {
      type: ContentTypes.TOOL_CALL,
      tool_call: { id: 'ran', name: 'search', args: '{}', output: 'found' },
    },
    {
      type: ContentTypes.TOOL_CALL,
      tool_call: { id: 'waited', name: 'send', args: '{}', awaitingApproval: true },
    },
  ];

  it('says that a file is gone, and that only the call that waited did not run', () => {
    const content = turn();
    expect(endWithoutFile(new AttachmentObjectNotFoundError('file-1'), content)).toBe(true);
    expect(content).toEqual([
      turn()[0],
      {
        type: 'tool_call',
        tool_call: {
          id: 'waited',
          name: 'send',
          args: '{}',
          progress: 1,
          output: expect.stringMatching(/^Blocked: /),
        },
      },
      { type: 'error', error: '{"type":"file_unavailable"}' },
    ]);
  });

  it('leaves the turn to others for any other error', () => {
    const content = turn();
    expect(endWithoutFile(new Error('down'), content)).toBe(false);
    expect(content).toEqual(turn());
  });
});
