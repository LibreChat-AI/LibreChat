/**
 * @jest-environment jsdom
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { initEnglish } from '../../../__fixtures__/i18n';
import ImageGen from '../ImageGen';

beforeAll(initEnglish);

const getProgressLabel = (progress: number) =>
  progress >= 1 ? 'Image created' : 'Generating image...';

jest.mock('../ImageGenText', () => ({
  __esModule: true,
  default: ({ progress, error }: { progress: number; error?: boolean }) => (
    <span data-testid="progress-text">{error ? 'Error' : getProgressLabel(progress)}</span>
  ),
}));

const mockImageRender = jest.fn();

jest.mock('../Image', () => ({
  __esModule: true,
  default: (props: Record<string, unknown>) => {
    mockImageRender(props);
    return (
      <div
        data-testid="image"
        data-width={props.width == null ? '' : String(props.width)}
        data-height={props.height == null ? '' : String(props.height)}
      />
    );
  },
}));

const defaultProps = {
  initialProgress: 1,
  isSubmitting: false,
  toolName: 'image_gen_oai',
  args: '{}',
  output: '',
};

const renderImageGen = (props: Partial<typeof defaultProps> = {}) =>
  render(
    <>
      <ImageGen {...defaultProps} {...props} />
    </>,
  );

describe('ImageGen - LGCY-01: Legacy and agent-style unification', () => {
  it('handles history reload state (initialProgress=1, no isSubmitting)', () => {
    renderImageGen({
      initialProgress: 1,
      isSubmitting: false,
    });

    const progressText = screen.getByTestId('progress-text');
    expect(progressText).toHaveTextContent('Image created');
  });
});

describe('ImageGen - A11Y-04: screen reader status announcements', () => {
  it('includes sr-only aria-live region for status announcements', () => {
    renderImageGen({
      initialProgress: 1,
      isSubmitting: false,
      args: '{"prompt":"test"}',
      output: '',
    });

    const liveRegion = document.querySelector('[aria-live="polite"]');
    expect(liveRegion).not.toBeNull();
    expect(liveRegion!.className).toContain('sr-only');
    expect(liveRegion).toHaveTextContent('Image created');
  });
});

describe('ImageGen - dimension pass-through', () => {
  beforeEach(() => {
    mockImageRender.mockClear();
  });

  function renderAttachment(
    args: string,
    file: { file_id: string; filename: string; width?: number; height?: number },
  ) {
    const attachment = { ...file, filepath: '/images/' + file.filename } as NonNullable<
      React.ComponentProps<typeof ImageGen>['attachments']
    >[number];
    render(
      <ImageGen
        initialProgress={1}
        isSubmitting={false}
        toolName="image_gen_oai"
        args={args}
        attachments={[attachment]}
      />,
    );
  }

  it('prefers stored attachment dimensions over requested size', () => {
    renderAttachment('{"size":"1024x1024"}', {
      file_id: 'f1',
      filename: 'gen.png',
      width: 1536,
      height: 1024,
    });

    expect(mockImageRender).toHaveBeenCalledWith(
      expect.objectContaining({ width: 1536, height: 1024 }),
    );
  });

  it('falls back to valid requested size when attachment dimensions are missing or corrupted', () => {
    renderAttachment('{"size":"1536x1024"}', {
      file_id: 'f2',
      filename: 'gen.png',
      width: -10,
      height: 0,
    });

    expect(mockImageRender).toHaveBeenCalledWith(
      expect.objectContaining({ width: 1536, height: 1024 }),
    );
  });

  it('leaves dimensions undefined instead of forcing 1:1 when both size and attachment metadata are absent', () => {
    renderAttachment('{"prompt":"landscape panorama"}', {
      file_id: 'f3',
      filename: 'panorama.png',
    });

    expect(mockImageRender).toHaveBeenCalledWith(
      expect.objectContaining({ width: undefined, height: undefined }),
    );
  });
});
