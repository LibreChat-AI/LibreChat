import { ContentTypes } from 'librechat-data-provider';
import type { TMessageContentParts } from 'librechat-data-provider';
import { applyResumeContext, buildPendingAction, toClientPendingAction } from './policy';
import { settleAttachmentError, listRunFiles, readPausedFiles } from './missing';
import { AttachmentObjectNotFoundError } from '~/files/encode/utils';
import { buildToolApprovalPayload } from './__fixtures__/approval';
import { AgentAttachmentLimitError } from '../attachments';

describe('settleAttachmentError', () => {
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
    expect(settleAttachmentError(new AttachmentObjectNotFoundError('file-1'), content)).toBe(true);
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

  it('throws on what is over a limit, and leaves the answer as it was', () => {
    const content = turn();
    const error = new AgentAttachmentLimitError('count', 3, 2);
    expect(() => settleAttachmentError(error, content)).toThrow(error);
    expect(content).toEqual(turn());
  });

  it('leaves the turn to others for any other error', () => {
    const content = turn();
    expect(settleAttachmentError(new Error('down'), content)).toBe(false);
    expect(content).toEqual(turn());
  });
});

describe('the files of a run that waits', () => {
  const options = {
    currentRequestAttachments: [{ file_id: 'sent' }],
    excludedFiles: ['excluded'],
  };
  const contentParts: TMessageContentParts[] = [
    { type: ContentTypes.STEER, steer: 'Use this one', files: [{ file_id: 'steered' }] },
  ];

  it('leave out one of the message itself too', () => {
    const excludedFiles = ['sent', 'named'];
    const run = { options: { ...options, excludedFiles }, contentParts };
    expect(listRunFiles({ ...run, checkpointFileIds: ['named'] })).toEqual(['steered']);
  });

  it('are those it found, each once, without what the conversation leaves out', () => {
    const found = ['earlier', 'excluded', 'sent'].map((id): [string, object] => [id, {}]);
    const authorizedHistoricalFiles = new Map(found);
    expect(listRunFiles({ options, contentParts, authorizedHistoricalFiles })).toEqual([
      'earlier',
      'sent',
      'steered',
    ]);
  });

  it('stay the same over a second pause', () => {
    const resumed = { options, contentParts, checkpointFileIds: ['named'] };
    const listed = listRunFiles({ ...resumed, pausedFileIds: ['earlier'] });
    expect(listed).toEqual(['earlier', 'sent', 'steered']);
    expect(listRunFiles(resumed)).toEqual(['named', 'sent', 'steered']);
  });

  it('are kept on the server, and are nothing to a release that does not know them', () => {
    const resumeContext = { model: 'one', fileIds: ['earlier'] };
    const action = buildPendingAction(buildToolApprovalPayload([]), {
      streamId: 'run',
      resumeContext,
    });
    expect(readPausedFiles(action)).toEqual(['earlier']);
    expect(JSON.stringify(toClientPendingAction(action))).not.toContain('earlier');
    const body = {};
    applyResumeContext(body, resumeContext);
    expect(body).toEqual({ model: 'one' });
  });

  it('are unknown if an earlier release paused it', () => {
    const action = buildPendingAction(buildToolApprovalPayload([]), { streamId: 'run' });
    expect(readPausedFiles(action)).toBeUndefined();
  });
});
