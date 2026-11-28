import React from 'react';
import { ContentTypes } from 'librechat-data-provider';
import { render, screen } from '@testing-library/react';
import type { TMessageContentParts } from 'librechat-data-provider';
import Part from '../Part';

jest.mock('../MediaJob', () => ({
  __esModule: true,
  default: ({ jobId }: { jobId: string }) => <div data-testid="media-job" data-job-id={jobId} />,
}));

const JOB_ID = 'a1b2c3d4e5f6a7b8c9d0e1f2';

const clipCall = (output: string): TMessageContentParts =>
  ({
    type: ContentTypes.TOOL_CALL,
    [ContentTypes.TOOL_CALL]: {
      id: 'call_clip',
      name: 'create_remotion_clip',
      args: '{"title":"x","scenes":[]}',
      output,
      progress: 1,
    },
  }) as unknown as TMessageContentParts;

describe('stored create_remotion_clip tool calls', () => {
  it('still draw the clip job card from the job link in the tool output', () => {
    render(
      <Part
        part={clipCall(`Started. [🎬 clip](/api/media/jobs/${JOB_ID})`)}
        isSubmitting={false}
        showCursor={false}
        isCreatedByUser={false}
      />,
    );
    expect(screen.getByTestId('media-job')).toHaveAttribute('data-job-id', JOB_ID);
  });
});
