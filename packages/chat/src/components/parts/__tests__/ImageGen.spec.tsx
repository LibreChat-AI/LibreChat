/**
 * @jest-environment jsdom
 */
import React from 'react';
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

describe('ImageGen - LGCY-01: Modern visual patterns', () => {
  it('renders ToolIcon with type="image_gen" for agent-style tools', () => {
    renderImageGen({
      toolName: 'image_gen_oai',
      isSubmitting: false,
      initialProgress: 1,
      args: '{}',
      output: '',
    });

    const icon = screen.queryByTestId('tool-icon');
    expect(icon).toBeInTheDocument();
    expect(icon).toHaveAttribute('data-type', 'image_gen');
  });

  it('renders ToolIcon with type="image_gen" for legacy tools', () => {
    renderImageGen({
      initialProgress: 1,
      args: '{"prompt":"test"}',
    });

    const icon = screen.queryByTestId('tool-icon');
    expect(icon).toBeInTheDocument();
  });

  it('does not render ProgressCircle', () => {
    renderImageGen();

    expect(screen.queryByTestId('progress-circle')).not.toBeInTheDocument();
    expect(document.querySelector('.progress-circle')).toBeNull();
  });

  it('renders PixelCard during agent-style image generation', () => {
    renderImageGen({
      isSubmitting: true,
      initialProgress: 0.5,
      toolName: 'image_gen_oai',
      args: '{"size":"1024x1024"}',
    });

    expect(screen.getByTestId('pixel-card')).toBeInTheDocument();
  });
});

describe('ImageGen - LGCY-01: Legacy and agent-style unification', () => {
  it('accepts legacy props (initialProgress + args only)', () => {
    const { container } = render(
      <>
        <ImageGen
          initialProgress={1}
          isSubmitting={false}
          toolName=""
          args='{"prompt":"a cat"}'
          output=""
        />
      </>,
    );

    expect(container).toBeTruthy();
  });

  it('accepts agent-style props (full set)', () => {
    const { container } = renderImageGen({
      initialProgress: 1,
      isSubmitting: false,
      toolName: 'image_gen_oai',
      args: '{"prompt":"a cat","size":"1024x1024"}',
      output: 'https://example.com/image.png',
    });

    expect(container).toBeTruthy();
  });

  it('handles history reload state (initialProgress=1, no isSubmitting)', () => {
    renderImageGen({
      initialProgress: 1,
      isSubmitting: false,
    });

    const progressText = screen.getByTestId('progress-text');
    expect(progressText).toHaveTextContent('Image created');
  });
});

describe('ImageGen - LGCY-03: Localization', () => {
  it('does not contain hardcoded "Creating Image" text', () => {
    const { container } = renderImageGen({
      isSubmitting: true,
      initialProgress: 0.5,
      args: '{}',
    });

    expect(container.textContent).not.toContain('Creating Image');
  });

  it('does not contain hardcoded "Finished." text', () => {
    const { container } = renderImageGen({
      initialProgress: 1,
      isSubmitting: false,
    });

    expect(container.textContent).not.toContain('Finished.');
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
});
