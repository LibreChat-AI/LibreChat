/**
 * @jest-environment jsdom
 */
import React from 'react';
import { FileContext } from 'librechat-data-provider';
import { render, screen } from '@testing-library/react';
import { initEnglish } from '../../../__fixtures__/i18n';
import ImageGen from '../ImageGen';

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  PixelCard: (props: Record<string, unknown>) => (
    <div data-testid="pixel-card" data-progress={props.progress} />
  ),
}));

beforeAll(initEnglish);

jest.mock('../../../react/parts/useProgress', () => ({
  __esModule: true,
  default: (initialProgress: number) => (initialProgress >= 1 ? 1 : initialProgress),
}));

const getProgressLabel = (progress: number) =>
  progress >= 1 ? 'Image created' : 'Generating image...';

jest.mock('../ImageGenText', () => ({
  __esModule: true,
  default: ({
    toolName,
    progress,
    error,
    onClick,
    hasInput,
    isExpanded,
  }: {
    toolName: string;
    progress: number;
    error?: boolean;
    onClick?: () => void;
    hasInput?: boolean;
    isExpanded?: boolean;
  }) => (
    <button
      data-testid="progress-text"
      data-tool-name={toolName}
      data-progress={progress}
      data-error={error}
      data-has-input={hasInput}
      data-is-expanded={isExpanded}
      onClick={onClick}
      type="button"
    >
      {error ? 'Error' : getProgressLabel(progress)}
    </button>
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

jest.mock('../ToolIcon', () => ({
  __esModule: true,
  default: ({ type, isAnimating }: { type: string; isAnimating?: boolean }) => (
    <span data-testid="tool-icon" data-type={type} data-animating={isAnimating} />
  ),
}));

jest.mock('../../../core/parts/output', () => ({
  ...jest.requireActual('../../../core/parts/output'),
  isError: (output: string) => typeof output === 'string' && output.toLowerCase().includes('error'),
}));

jest.mock('../../../core/scaleImage', () => ({
  scaleImage: () => ({ width: '512px', height: '512px' }),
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

  it('prefers stored attachment dimensions over requested size', () => {
    render(
      <ImageGen
        initialProgress={1}
        isSubmitting={false}
        toolName="image_gen_oai"
        args='{"size":"1024x1024"}'
        attachments={[
          {
            file_id: 'f1',
            filename: 'gen.png',
            filepath: '/images/gen.png',
            width: 1536,
            height: 1024,
          } as unknown as NonNullable<React.ComponentProps<typeof ImageGen>['attachments']>[number],
        ]}
      />,
    );

    expect(mockImageRender).toHaveBeenCalledWith(
      expect.objectContaining({ width: 1536, height: 1024 }),
    );
  });

  it('falls back to valid requested size when attachment dimensions are missing or corrupted', () => {
    render(
      <ImageGen
        initialProgress={1}
        isSubmitting={false}
        toolName="image_gen_oai"
        args='{"size":"1536x1024"}'
        attachments={[
          {
            file_id: 'f2',
            filename: 'gen.png',
            filepath: '/images/gen.png',
            width: -10,
            height: 0,
          } as unknown as NonNullable<React.ComponentProps<typeof ImageGen>['attachments']>[number],
        ]}
      />,
    );

    expect(mockImageRender).toHaveBeenCalledWith(
      expect.objectContaining({ width: 1536, height: 1024 }),
    );
  });

  it('leaves dimensions undefined instead of forcing 1:1 when both size and attachment metadata are absent', () => {
    render(
      <ImageGen
        initialProgress={1}
        isSubmitting={false}
        toolName="image_gen_oai"
        args='{"prompt":"landscape panorama"}'
        attachments={[
          {
            file_id: 'f3',
            filename: 'panorama.png',
            filepath: '/images/panorama.png',
          } as unknown as NonNullable<React.ComponentProps<typeof ImageGen>['attachments']>[number],
        ]}
      />,
    );

    expect(mockImageRender).toHaveBeenCalledWith(
      expect.objectContaining({ width: undefined, height: undefined }),
    );
  });

  it('marks the generated picture with image-generation context', () => {
    render(
      <ImageGen
        initialProgress={1}
        isSubmitting={false}
        toolName="image_gen_oai"
        args="{}"
        attachments={[
          {
            file_id: 'f4',
            filename: 'gen.png',
            filepath: '/images/gen.png',
          } as unknown as NonNullable<React.ComponentProps<typeof ImageGen>['attachments']>[number],
        ]}
      />,
    );

    expect(mockImageRender).toHaveBeenCalledWith(
      expect.objectContaining({ context: FileContext.image_generation }),
    );
  });
});
