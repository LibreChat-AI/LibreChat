/**
 * @jest-environment jsdom
 */
import React from 'react';
import '@testing-library/jest-dom';
import userEvent from '@testing-library/user-event';
import { apiBaseUrl } from 'librechat-data-provider';
import { render, screen, fireEvent } from '@testing-library/react';
import { OGDialog, OGDialogContent, OGDialogTitle } from '@librechat/client';
import { initEnglish } from '../../../../__fixtures__/i18n';
import ImagePreview from '../ImagePreview';

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: jest.fn(() => ''),
}));

beforeAll(initEnglish);

const saved = '/images/user/photo%20one.png?v=2';

describe('ImagePreview sources', () => {
  afterEach(() => {
    jest.mocked(apiBaseUrl).mockReturnValue('');
  });

  test.each([
    { name: 'a stored image at the deployment root', base: '', url: saved },
    { name: 'a stored image under a deployment prefix', url: saved, src: `/apps/chat${saved}` },
    { name: 'an already-prefixed image', url: `/apps/chat${saved}` },
    {
      name: 'an already-prefixed image under /api/chat',
      base: '/api/chat',
      url: `/api/chat${saved}`,
    },
    {
      name: 'an already-prefixed image under /images/chat',
      base: '/images/chat',
      url: `/images/chat${saved}`,
    },
    { name: 'a fresh upload', url: 'blob:https://chat.example.test/preview' },
    { name: 'a signed image', url: 'https://storage.example.test/photo.png?sig=1' },
    { name: 'a protocol-relative image', url: '//storage.example.test/photo.png' },
    { name: 'a data URL', url: 'data:image/png;base64,AAAA' },
    { name: 'an unrelated root path', url: '/static/photo.png' },
  ])('uses the right source for $name in both views', ({ base = '/apps/chat', url, src = url }) => {
    jest.mocked(apiBaseUrl).mockReturnValue(base);
    const { container } = render(<ImagePreview url={url} alt="Photo" />);

    expect(container.querySelector('img')).toHaveAttribute('src', src);
    fireEvent.click(screen.getByRole('button', { name: 'View Photo in full size' }));
    expect(screen.getByRole('img', { name: 'Photo' })).toHaveAttribute('src', src);
  });
});

describe('ImagePreview while uploading', () => {
  test('tells a screen reader how far the upload is', () => {
    render(<ImagePreview url="/img.png" alt="chart.png" progress={0.42} />);

    expect(
      screen.getByRole('button', { name: 'View chart.png in full size, uploading: 42%' }),
    ).toBeInTheDocument();
  });
});

/**
 * The expand affordance is decorative (aria-hidden), so it is asserted through the
 * opacity utilities that actually drive its visibility.
 */
const getAffordance = (container: HTMLElement) =>
  container.querySelector('[aria-hidden="true"]') as HTMLElement;

describe('ImagePreview expand affordance', () => {
  const trigger = () => screen.getByRole('button', { name: 'View Preview image in full size' });

  test('is hidden at rest', () => {
    const { container } = render(<ImagePreview url="/img.png" />);

    expect(getAffordance(container)).toHaveClass('opacity-0');
  });

  test('appears on hover', () => {
    const { container } = render(<ImagePreview url="/img.png" />);

    fireEvent.mouseEnter(trigger());

    expect(getAffordance(container)).toHaveClass('opacity-100');
  });

  test('appears on keyboard focus', () => {
    const { container } = render(<ImagePreview url="/img.png" />);

    fireEvent.focus(trigger());

    expect(getAffordance(container)).toHaveClass('opacity-100');
  });

  test('hides again on blur', () => {
    const { container } = render(<ImagePreview url="/img.png" />);

    fireEvent.focus(trigger());
    fireEvent.blur(trigger());

    expect(getAffordance(container)).toHaveClass('opacity-0');
  });

  test('stays visible while focused after the pointer leaves', () => {
    const { container } = render(<ImagePreview url="/img.png" />);

    fireEvent.focus(trigger());
    fireEvent.mouseEnter(trigger());
    fireEvent.mouseLeave(trigger());

    expect(getAffordance(container)).toHaveClass('opacity-100');
  });

  test('keeps a visible focus ring on the trigger', () => {
    render(<ImagePreview url="/img.png" />);

    expect(trigger()).toHaveClass('focus-visible:ring-2');
  });
});

describe('ImagePreview scroll lock, accessibility, and error fallback', () => {
  beforeEach(() => {
    document.body.style.overflow = '';
  });

  test('does not manually mutate document.body.style.overflow on mount, open, close, or unmount', () => {
    document.body.style.overflow = 'clip';
    const { unmount } = render(<ImagePreview url="/img.png" alt="Sample diagram" />);
    expect(document.body.style.overflow).toBe('clip');

    fireEvent.click(screen.getByRole('button', { name: 'View Sample diagram in full size' }));
    const dialog = screen.getByRole('dialog', { name: 'Sample diagram' });
    expect(dialog).toBeInTheDocument();
    expect(document.body.style.overflow).toBe('clip');

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(document.body.style.overflow).toBe('clip');

    unmount();
    expect(document.body.style.overflow).toBe('clip');
  });

  test('uses motion-reduce guards and avoids transition-all on the expand icon', () => {
    const { container } = render(<ImagePreview url="/img.png" />);
    const overlay = getAffordance(container);
    const icon = overlay.querySelector('svg');
    expect(overlay).toHaveClass('motion-reduce:transition-none');
    expect(icon).toHaveClass('transition-transform', 'motion-reduce:transition-none');
    expect(icon?.getAttribute('class')).not.toContain('transition-all');
  });

  test('renders semantic fallback on error, retries on preview open, preserves onErrorCapture propagation, and recovers on load or URL change', () => {
    const onErrorCapture = jest.fn();
    const { container, rerender } = render(
      <div onErrorCapture={onErrorCapture}>
        <ImagePreview url="/broken.png" alt="Broken upload" />
      </div>,
    );

    const thumb = container.querySelector('img');
    expect(thumb).not.toBeNull();
    fireEvent.error(thumb!);
    expect(onErrorCapture).toHaveBeenCalledTimes(1);

    // Thumbnail swaps to fallback icon; opening preview mounts a fresh retry <img>
    expect(container.querySelector('img')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'View Broken upload in full size' }));
    const modalImg = screen.getByRole('img', { name: 'Broken upload' });
    expect(modalImg).toHaveAttribute('src', '/broken.png');

    // If the modal retry also fails, the semantic error fallback renders
    fireEvent.error(modalImg);
    const fallback = screen.getByTestId('image-preview-error');
    expect(fallback).toHaveAttribute('role', 'img');
    expect(fallback).toHaveAttribute('aria-label', 'Broken upload — Image unavailable');
    expect(fallback).toHaveTextContent('Broken upload');
    expect(fallback).toHaveTextContent('Image unavailable');

    // Closing and reopening retries loading; a successful load recovers both modal and thumbnail
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('button', { name: 'View Broken upload in full size' }));
    const retryImg = screen.getByRole('img', { name: 'Broken upload' });
    fireEvent.load(retryImg);
    expect(screen.queryByTestId('image-preview-error')).not.toBeInTheDocument();
    expect(container.querySelector('img')).toHaveAttribute('src', '/broken.png');

    // Failing again and changing url clears the error state
    fireEvent.error(retryImg);
    expect(screen.getByTestId('image-preview-error')).toBeInTheDocument();
    rerender(
      <div onErrorCapture={onErrorCapture}>
        <ImagePreview url="/recovered.png" alt="Broken upload" />
      </div>,
    );
    expect(screen.queryByTestId('image-preview-error')).not.toBeInTheDocument();
  });

  test('closes on Escape when a lower OGDialog still holds the top DismissableLayer', async () => {
    const outerClose = jest.fn();
    const tree = (showOuter: boolean) => (
      <>
        <style>{'.z-\\[250\\] { z-index: 250; }'}</style>
        <ImagePreview url="/nested.png" alt="Nested sample" />
        {showOuter && (
          <OGDialog open onOpenChange={outerClose}>
            <OGDialogContent>
              <OGDialogTitle>File library</OGDialogTitle>
              <button type="button">Library control</button>
            </OGDialogContent>
          </OGDialog>
        )}
      </>
    );

    const { rerender } = render(tree(false));
    fireEvent.click(screen.getByRole('button', { name: 'View Nested sample in full size' }));
    expect(screen.getByRole('dialog', { name: 'Nested sample' })).toBeInTheDocument();

    // Mounting OGDialog after ImagePreview leaves OGDialog as Radix's highest DismissableLayer
    // (same state as the commit-to-effect window before a newly opened ImagePreview takes over)
    // while ImagePreview remains visually frontmost at z-index 250.
    rerender(tree(true));
    expect(screen.getByRole('dialog', { name: 'File library' })).toBeInTheDocument();

    await userEvent.keyboard('{Escape}');

    expect(screen.queryByRole('dialog', { name: 'Nested sample' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'File library' })).toBeInTheDocument();
    expect(outerClose).not.toHaveBeenCalled();
  });
});
