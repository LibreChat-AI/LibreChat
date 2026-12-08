import React from 'react';
import '@testing-library/jest-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import { useImageLoad, normalizeImageSrc } from '../useImageLoad';

function ImageProbe({ src }: { src?: string | null }) {
  const {
    src: resolved,
    status,
    showImage,
    isLoaded,
    hasError,
    imgRef,
    onLoad,
    onError,
  } = useImageLoad(src);

  return (
    <div
      data-testid="probe"
      data-status={status}
      data-loaded={String(isLoaded)}
      data-error={String(hasError)}
    >
      {showImage && resolved != null ? (
        <img
          key={resolved}
          ref={imgRef}
          src={resolved}
          alt="Probe"
          onLoad={onLoad}
          onError={onError}
        />
      ) : (
        <span data-testid="fallback">fallback</span>
      )}
    </div>
  );
}

describe('normalizeImageSrc', () => {
  it('accepts valid http, https, blob, data:image, relative, and protocol-relative URLs', () => {
    expect(normalizeImageSrc('https://cdn.example.com/a.png')).toBe(
      'https://cdn.example.com/a.png',
    );
    expect(normalizeImageSrc('  http://localhost:3080/a.png  ')).toBe(
      'http://localhost:3080/a.png',
    );
    expect(normalizeImageSrc('blob:http://localhost/123')).toBe('blob:http://localhost/123');
    expect(normalizeImageSrc('data:image/svg+xml;utf8,<svg/>')).toBe(
      'data:image/svg+xml;utf8,<svg/>',
    );
    expect(normalizeImageSrc('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA');
    expect(normalizeImageSrc('/images/avatar.png')).toBe('/images/avatar.png');
    expect(normalizeImageSrc('assets/logo.svg')).toBe('assets/logo.svg');
    expect(normalizeImageSrc('//cdn.example.com/logo.png')).toBe('//cdn.example.com/logo.png');
  });

  it('rejects null, empty, whitespace, and non-image URI schemes', () => {
    expect(normalizeImageSrc(null)).toBeNull();
    expect(normalizeImageSrc(undefined)).toBeNull();
    expect(normalizeImageSrc('')).toBeNull();
    expect(normalizeImageSrc('   \t\n  ')).toBeNull();
    expect(normalizeImageSrc('javascript:alert(1)')).toBeNull();
    expect(normalizeImageSrc('vbscript:msgbox(1)')).toBeNull();
    expect(normalizeImageSrc('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(normalizeImageSrc('file:///etc/passwd')).toBeNull();
  });
});

describe('useImageLoad', () => {
  it('transitions from loading to loaded and preserves state across re-renders with the same src', () => {
    const { rerender } = render(<ImageProbe src="/images/ok.png" />);
    const img = screen.getByRole('img', { name: 'Probe' });
    expect(screen.getByTestId('probe')).toHaveAttribute('data-status', 'loading');

    fireEvent.load(img);
    expect(screen.getByTestId('probe')).toHaveAttribute('data-status', 'loaded');

    rerender(<ImageProbe src="/images/ok.png" />);
    expect(screen.getByRole('img', { name: 'Probe' })).toBe(img);
    expect(screen.getByTestId('probe')).toHaveAttribute('data-status', 'loaded');
  });

  it('falls back on error and recovers immediately when src changes', () => {
    const { rerender } = render(<ImageProbe src="/images/404.png" />);
    fireEvent.error(screen.getByRole('img', { name: 'Probe' }));

    expect(screen.getByTestId('fallback')).toBeInTheDocument();
    expect(screen.getByTestId('probe')).toHaveAttribute('data-error', 'true');

    rerender(<ImageProbe src="/images/valid.png" />);
    const recoveredImg = screen.getByRole('img', { name: 'Probe' });
    expect(recoveredImg).toHaveAttribute('src', '/images/valid.png');
    expect(screen.getByTestId('probe')).toHaveAttribute('data-error', 'false');

    fireEvent.load(recoveredImg);
    expect(screen.getByTestId('probe')).toHaveAttribute('data-loaded', 'true');
  });

  it('allows retrying the original URL after clearing or changing src', () => {
    const { rerender } = render(<ImageProbe src="/images/flaky.png" />);
    fireEvent.error(screen.getByRole('img', { name: 'Probe' }));
    expect(screen.getByTestId('fallback')).toBeInTheDocument();

    rerender(<ImageProbe src={null} />);
    rerender(<ImageProbe src="/images/flaky.png" />);

    const retried = screen.getByRole('img', { name: 'Probe' });
    expect(retried).toHaveAttribute('src', '/images/flaky.png');
    fireEvent.load(retried);
    expect(screen.getByTestId('probe')).toHaveAttribute('data-loaded', 'true');
  });

  it('ignores stale async error events from a superseded src', () => {
    let capturedOnError: ((event: React.SyntheticEvent<HTMLImageElement>) => void) | undefined;

    function StaleProbe({ src }: { src: string }) {
      const state = useImageLoad(src);
      if (src === '/images/slow-broken.png') {
        capturedOnError = state.onError;
      }
      return state.showImage && state.src ? (
        <img src={state.src} alt="StaleProbe" onLoad={state.onLoad} onError={state.onError} />
      ) : (
        <span data-testid="stale-fallback">fallback</span>
      );
    }

    const { rerender } = render(<StaleProbe src="/images/slow-broken.png" />);
    const oldImg = screen.getByRole('img', { name: 'StaleProbe' });

    rerender(<StaleProbe src="/images/new-valid.png" />);
    const newImg = screen.getByRole('img', { name: 'StaleProbe' });
    expect(newImg).toHaveAttribute('src', '/images/new-valid.png');

    // Simulate a late async error callback from the superseded image
    capturedOnError?.({
      currentTarget: oldImg,
    } as React.SyntheticEvent<HTMLImageElement>);

    expect(screen.queryByTestId('stale-fallback')).not.toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'StaleProbe' })).toHaveAttribute(
      'src',
      '/images/new-valid.png',
    );
  });

  it('immediately promotes already-cached images when complete and naturalWidth > 0', () => {
    const completeDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'complete');
    const widthDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'naturalWidth');
    Object.defineProperty(HTMLImageElement.prototype, 'complete', {
      configurable: true,
      get: () => true,
    });
    Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', {
      configurable: true,
      get: () => 64,
    });

    try {
      render(<ImageProbe src="/images/cached.png" />);
      expect(screen.getByTestId('probe')).toHaveAttribute('data-status', 'loaded');
      expect(screen.getByTestId('probe')).toHaveAttribute('data-loaded', 'true');
    } finally {
      if (completeDesc) {
        Object.defineProperty(HTMLImageElement.prototype, 'complete', completeDesc);
      } else {
        delete (HTMLImageElement.prototype as { complete?: boolean }).complete;
      }
      if (widthDesc) {
        Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', widthDesc);
      } else {
        delete (HTMLImageElement.prototype as { naturalWidth?: number }).naturalWidth;
      }
    }
  });
});
