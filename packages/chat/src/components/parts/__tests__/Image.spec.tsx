/**
 * @jest-environment jsdom
 */
import React from 'react';
import { FileContext, QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MediaBaseContext } from '../../../react/parts/media';
import Image, { _resetImageCaches } from '../Image';

function withQueryClient(ui: React.ReactElement, client = new QueryClient()) {
  return <QueryClientProvider client={client}>{ui}</QueryClientProvider>;
}

function renderImage(ui: React.ReactElement, client?: QueryClient) {
  return render(withQueryClient(ui, client));
}

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
}));

jest.mock('@librechat/client', () => ({
  cn: (...classes: (string | boolean | undefined | null)[]) =>
    classes
      .flat(Infinity)
      .filter((c): c is string => typeof c === 'string' && c.length > 0)
      .join(' '),
  Button: ({
    children,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string; size?: string }) => (
    <button {...props}>{children}</button>
  ),
  Skeleton: ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
    <div data-testid="skeleton" className={className} {...props} />
  ),
  useLocalize: () => (key: string, values?: { 0?: string; 1?: string }) => {
    const labels: Record<string, string> = {
      com_ui_image_unavailable: 'Image unavailable',
      com_ui_download: 'Download',
      com_ui_view_image_in_dialog: `View ${values?.[0]} in dialog`,
      com_ui_view_labeled_image_in_dialog: `View ${values?.[0]} in dialog, ${values?.[1]}`,
      com_ui_labeled_image_alt: `${values?.[0]}, ${values?.[1]}`,
      com_ui_watermark: 'Generated',
    };
    return labels[key] ?? key;
  },
}));

jest.mock('../DialogImage', () => ({
  __esModule: true,
  default: ({
    isOpen,
    src,
    downloadImage,
  }: {
    isOpen: boolean;
    src: string;
    downloadImage: () => void;
  }) =>
    isOpen ? (
      <div data-testid="dialog-image" data-src={src}>
        <button onClick={downloadImage}>Save</button>
      </div>
    ) : null,
}));

describe('Image', () => {
  const defaultProps = {
    imagePath: '/images/test.png',
    altText: 'Test image',
  };

  beforeEach(() => {
    _resetImageCaches();
    jest.clearAllMocks();
  });

  describe('rendering without dimensions', () => {
    it('renders with max-h-[45vh] height constraint', () => {
      renderImage(<Image {...defaultProps} />);
      const img = screen.getByRole('img');
      expect(img.className).toContain('max-h-[45vh]');
    });

    it('renders with max-w-full to prevent landscape clipping', () => {
      renderImage(<Image {...defaultProps} />);
      const img = screen.getByRole('img');
      expect(img.className).toContain('max-w-full');
    });

    it('renders with w-auto and h-auto for natural aspect ratio', () => {
      renderImage(<Image {...defaultProps} />);
      const img = screen.getByRole('img');
      expect(img.className).toContain('w-auto');
      expect(img.className).toContain('h-auto');
    });

    it('does not show skeleton without dimensions', () => {
      renderImage(<Image {...defaultProps} />);
      expect(screen.queryByTestId('skeleton')).not.toBeInTheDocument();
    });

    it('reserves no box without dimensions', () => {
      renderImage(<Image {...defaultProps} />);
      const button = screen.getByRole('button');
      expect(button).not.toHaveClass('chat-image-sized');
      expect(button.style.getPropertyValue('--chat-image-ratio')).toBe('');
    });
  });

  describe('rendering with dimensions', () => {
    it('shows skeleton behind image', () => {
      renderImage(<Image {...defaultProps} width={1024} height={1792} />);
      expect(screen.getByTestId('skeleton')).toBeInTheDocument();
    });

    it('reserves the box from the image’s height over its width', () => {
      renderImage(<Image {...defaultProps} width={1024} height={1792} />);
      const button = screen.getByRole('button');
      expect(button).toHaveClass('chat-image-sized');
      expect(button.style.getPropertyValue('--chat-image-ratio')).toBe('1.75');
    });

    it('sizes a right-aligned frame itself, since its column is only as wide as its content', () => {
      const { rerender } = renderImage(
        <Image {...defaultProps} width={768} height={1024} alignRight />,
      );
      const button = screen.getByRole('button');
      expect(button).toHaveClass('chat-image-sized', 'chat-image-fit', 'max-w-full');
      expect(button).not.toHaveClass('w-full');
      expect(button.parentElement).toHaveClass('max-w-full');

      rerender(withQueryClient(<Image {...defaultProps} width={768} height={1024} />));
      expect(button).toHaveClass('chat-image-sized', 'w-full');
      expect(button).not.toHaveClass('chat-image-fit');
    });

    it('uses size-full object-contain on image when dimensions provided', () => {
      renderImage(<Image {...defaultProps} width={768} height={916} />);
      const img = screen.getByRole('img');
      expect(img.className).toContain('size-full');
      expect(img.className).toContain('object-contain');
    });

    it('skeleton is absolute inset-0', () => {
      renderImage(<Image {...defaultProps} width={512} height={512} />);
      const skeleton = screen.getByTestId('skeleton');
      expect(skeleton.className).toContain('absolute');
      expect(skeleton.className).toContain('inset-0');
    });

    it('marks URL as painted on load, removes skeleton immediately, and caches natural dimensions for remount', () => {
      const { unmount } = renderImage(<Image {...defaultProps} width={512} height={512} />);
      const img = screen.getByRole('img');

      expect(screen.getByTestId('skeleton')).toBeInTheDocument();

      Object.defineProperty(img, 'naturalWidth', { value: 800, configurable: true });
      Object.defineProperty(img, 'naturalHeight', { value: 400, configurable: true });
      fireEvent.load(img);

      expect(screen.queryByTestId('skeleton')).not.toBeInTheDocument();
      unmount();

      // Remount without explicit dims — cached natural dimensions reserve aspect ratio and skip skeleton
      renderImage(<Image {...defaultProps} />);
      const remountBtn = screen.getByRole('button');
      expect(remountBtn).toHaveClass('chat-image-sized');
      expect(remountBtn.style.getPropertyValue('--chat-image-ratio')).toBe('0.5');
      expect(screen.queryByTestId('skeleton')).not.toBeInTheDocument();
    });

    it.each([
      ['negative width', -200, 400],
      ['negative height', 400, -200],
      ['zero width', 0, 400],
      ['zero height', 400, 0],
      ['NaN', Number.NaN, 400],
      ['Infinity', Number.POSITIVE_INFINITY, 400],
    ])('rejects corrupted metadata (%s) instead of reserving a broken box', (_label, w, h) => {
      renderImage(<Image {...defaultProps} width={w} height={h} />);
      const button = screen.getByRole('button');
      expect(button).not.toHaveClass('chat-image-sized');
      expect(button.style.getPropertyValue('--chat-image-ratio')).toBe('');
      expect(screen.queryByTestId('skeleton')).not.toBeInTheDocument();
    });
  });

  describe('load failure fallback', () => {
    it('replaces broken image and skeleton with a semantic fallback preserving alt text and download button', () => {
      const { rerender } = renderImage(
        <Image
          imagePath="/images/missing.png"
          altText="Quarterly diagram"
          width={800}
          height={600}
        />,
      );
      expect(screen.getByTestId('skeleton')).toBeInTheDocument();

      fireEvent.error(screen.getByRole('img', { name: 'Quarterly diagram' }));

      expect(screen.queryByTestId('skeleton')).not.toBeInTheDocument();
      const fallback = screen.getByTestId('image-error-fallback');
      expect(fallback).toHaveTextContent('Quarterly diagram');
      expect(fallback).toHaveTextContent('Image unavailable');
      expect(
        screen.getByRole('img', { name: 'Quarterly diagram — Image unavailable' }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: 'Download Quarterly diagram' }),
      ).toBeInTheDocument();

      // Changing imagePath clears the error state for the new image
      rerender(
        withQueryClient(
          <Image
            imagePath="/images/recovered.png"
            altText="Quarterly diagram"
            width={800}
            height={600}
          />,
        ),
      );
      expect(screen.queryByTestId('image-error-fallback')).not.toBeInTheDocument();
      expect(screen.getByRole('img', { name: 'Quarterly diagram' })).toHaveAttribute(
        'src',
        '/images/recovered.png',
      );
    });

    it('draws the fallback path in the same box, and gives up only once that fails too', () => {
      renderImage(
        <Image
          imagePath="blob:dropped"
          fallbackPath="/images/stored.png"
          altText="Photo"
          alignRight
          width={600}
          height={800}
        />,
      );
      const box = screen.getByRole('button');
      fireEvent.error(screen.getByRole('img', { name: 'Photo' }));
      expect(screen.getByRole('img', { name: 'Photo' })).toHaveAttribute(
        'src',
        '/images/stored.png',
      );
      expect(screen.getByRole('button')).toBe(box);
      expect(screen.queryByTestId('image-error-fallback')).not.toBeInTheDocument();

      fireEvent.error(screen.getByRole('img', { name: 'Photo' }));
      expect(screen.getByTestId('image-error-fallback')).toBeInTheDocument();
    });
  });

  describe('common behavior', () => {
    it('aligns only explicitly marked images to the right', () => {
      const { rerender } = renderImage(<Image {...defaultProps} />);
      const wrapper = screen.getByRole('button').parentElement;
      expect(wrapper).not.toHaveClass('ms-auto');

      rerender(withQueryClient(<Image {...defaultProps} alignRight />));
      expect(wrapper).toHaveClass('ms-auto');
    });

    it('applies custom className to the button wrapper', () => {
      renderImage(<Image {...defaultProps} className="mb-4" />);
      const button = screen.getByRole('button');
      expect(button.className).toContain('mb-4');
    });

    it('sets correct alt text', () => {
      renderImage(<Image {...defaultProps} />);
      const img = screen.getByRole('img');
      expect(img).toHaveAttribute('alt', 'Test image');
    });

    it('has correct accessibility attributes on button', () => {
      renderImage(<Image {...defaultProps} />);
      const button = screen.getByRole('button');
      expect(button).toHaveAttribute('aria-label', 'View Test image in dialog');
      expect(button).toHaveAttribute('aria-haspopup', 'dialog');
    });
  });

  describe('dialog interaction', () => {
    it('opens dialog on button click', () => {
      renderImage(<Image {...defaultProps} />);
      expect(screen.queryByTestId('dialog-image')).not.toBeInTheDocument();

      const button = screen.getByRole('button');
      fireEvent.click(button);

      expect(screen.getByTestId('dialog-image')).toBeInTheDocument();
    });

    it('dialog is always mounted (not gated by load state)', () => {
      renderImage(<Image {...defaultProps} />);
      // DialogImage mock returns null when isOpen=false, but the component is in the tree
      // Clicking should immediately show it
      fireEvent.click(screen.getByRole('button'));
      expect(screen.getByTestId('dialog-image')).toBeInTheDocument();
    });
  });

  describe('download', () => {
    const { fetch } = global;
    const { createObjectURL, revokeObjectURL } = URL;

    afterEach(() => {
      global.fetch = fetch;
      Object.assign(URL, { createObjectURL, revokeObjectURL });
      jest.restoreAllMocks();
    });

    it.each([
      ['chart.png', 'image/webp', 'chart.webp'],
      ['chart.png', 'image/png', 'chart.png'],
    ])('saves %s that arrives as %s under %s', async (altText, type, expected) => {
      const blob = new Blob(['x'], { type });
      global.fetch = jest.fn().mockResolvedValue({ ok: true, blob: async () => blob });
      Object.assign(URL, { createObjectURL: () => 'blob:chart', revokeObjectURL: jest.fn() });
      const saved: string[] = [];
      jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
        this: HTMLAnchorElement,
      ) {
        saved.push(this.download);
      });

      renderImage(<Image {...defaultProps} altText={altText} />);
      fireEvent.click(screen.getByRole('button'));
      fireEvent.click(screen.getByText('Save'));

      await waitFor(() => expect(saved).toEqual([expected]));
    });
  });

  describe('image URL resolution', () => {
    it.each(['/images/test.png', '/sub/images/test.png'])(
      'resolves %s against the media base exactly once',
      (imagePath) => {
        renderImage(
          <MediaBaseContext.Provider value="/sub">
            <Image {...defaultProps} imagePath={imagePath} />
          </MediaBaseContext.Provider>,
        );
        expect(screen.getByRole('img')).toHaveAttribute('src', '/sub/images/test.png');
      },
    );

    it('passes absolute http URLs through unchanged', () => {
      renderImage(<Image {...defaultProps} imagePath="https://example.com/photo.jpg" />);
      const img = screen.getByRole('img');
      expect(img).toHaveAttribute('src', 'https://example.com/photo.jpg');
    });

    it('passes data URIs through unchanged', () => {
      renderImage(<Image {...defaultProps} imagePath="data:image/png;base64,abc" />);
      const img = screen.getByRole('img');
      expect(img).toHaveAttribute('src', 'data:image/png;base64,abc');
    });

    it('passes non-/images/ paths through unchanged', () => {
      renderImage(<Image {...defaultProps} imagePath="/other/path.png" />);
      const img = screen.getByRole('img');
      expect(img).toHaveAttribute('src', '/other/path.png');
    });
  });

  describe('AI label', () => {
    const { createObjectURL, revokeObjectURL } = URL;

    beforeEach(() => {
      Object.assign(URL, {
        createObjectURL: () => 'blob:labeled',
        revokeObjectURL: jest.fn(),
      });
      global.fetch = jest.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/config')) {
          return {
            ok: true,
            json: async () => ({
              watermark: {
                enabled: true,
                userConfigurable: true,
                defaultEnabled: true,
                languages: ['en'],
                text: '{{0}} Generated',
                position: 'bottom-right',
                size: 'large',
                language: 'en',
                color: 'whiteTransparent',
                includeMcp: false,
              },
            }),
          } as Response;
        }
        if (url.includes('/labeled')) {
          return {
            ok: true,
            blob: async () => new Blob(['labeled'], { type: 'image/png' }),
          } as Response;
        }
        return { ok: false, status: 404 } as Response;
      }) as typeof fetch;
    });

    afterEach(() => {
      Object.assign(URL, {
        createObjectURL: createObjectURL ?? (() => 'blob:labeled'),
        revokeObjectURL: revokeObjectURL ?? jest.fn(),
      });
    });

    it('reads watermark config from the loaded startup config', async () => {
      const client = new QueryClient();
      client.setQueryData([QueryKeys.startupConfig, true, 'default'], {
        watermark: {
          enabled: true,
          userConfigurable: true,
          defaultEnabled: true,
          languages: ['en'],
          text: 'AI-generated',
          position: 'bottom-right',
          size: 'large',
          language: 'en',
          color: 'blackTransparent',
          includeMcp: false,
        },
      });
      global.fetch = jest.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/labeled')) {
          return {
            ok: true,
            blob: async () => new Blob(['labeled'], { type: 'image/png' }),
          } as Response;
        }
        return { ok: false, status: 404 } as Response;
      }) as typeof fetch;

      renderImage(
        <Image
          {...defaultProps}
          fileId="file-1"
          context={FileContext.image_generation}
          imagePath="/images/generated.png"
        />,
        client,
      );
      await waitFor(() => {
        expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:labeled');
      });
      expect(global.fetch).not.toHaveBeenCalledWith(
        expect.stringContaining('/api/config'),
        expect.anything(),
      );
    });

    it('loads the labeled image from the labeled file route', async () => {
      renderImage(
        <Image
          {...defaultProps}
          fileId="file-1"
          context={FileContext.image_generation}
          imagePath="/images/generated.png"
        />,
      );
      await waitFor(() => {
        expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:labeled');
      });
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/labeled'),
        expect.anything(),
      );
    });

    it('keeps the original image when the labeled composite fails', async () => {
      global.fetch = jest.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/config')) {
          return {
            ok: true,
            json: async () => ({
              watermark: {
                enabled: true,
                userConfigurable: true,
                defaultEnabled: true,
                languages: ['en'],
                text: '{{0}} Generated',
                position: 'bottom-right',
                size: 'large',
                language: 'en',
                color: 'whiteTransparent',
                includeMcp: false,
              },
            }),
          } as Response;
        }
        if (url.includes('/labeled')) {
          return { ok: false, status: 500 } as Response;
        }
        return { ok: false, status: 404 } as Response;
      }) as typeof fetch;

      renderImage(
        <Image
          {...defaultProps}
          fileId="file-1"
          context={FileContext.image_generation}
          imagePath="/images/generated.png"
        />,
      );
      await waitFor(() => {
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/labeled'),
          expect.anything(),
        );
      });
      expect(screen.getByRole('img')).toHaveAttribute('src', '/images/generated.png');
    });

    it('includes the AI label in the image alt and the view-button name', async () => {
      renderImage(
        <Image
          {...defaultProps}
          fileId="file-1"
          context={FileContext.image_generation}
          imagePath="/images/generated.png"
        />,
      );
      await waitFor(() => {
        expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:labeled');
      });
      expect(screen.getByRole('img')).toHaveAttribute('alt', 'Test image, Generated');
      expect(
        screen.getByRole('button', { name: 'View Test image in dialog, Generated' }),
      ).toBeInTheDocument();
    });

    it('announces a locked burned label in the image alt and view-button name', async () => {
      global.fetch = jest.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/config')) {
          return {
            ok: true,
            json: async () => ({
              watermark: {
                enabled: true,
                userConfigurable: false,
                defaultEnabled: true,
                languages: ['en'],
                text: 'AI-generated',
                position: 'bottom-right',
                size: 'large',
                language: 'en',
                color: 'blackTransparent',
                includeMcp: false,
              },
            }),
          } as Response;
        }
        return { ok: false, status: 404 } as Response;
      }) as typeof fetch;

      renderImage(
        <Image
          {...defaultProps}
          fileId="file-1"
          context={FileContext.image_generation}
          imagePath="/images/generated.png"
        />,
      );
      await waitFor(() => {
        expect(screen.getByRole('img')).toHaveAttribute('alt', 'Test image, AI-generated');
      });
      expect(
        screen.getByRole('button', { name: 'View Test image in dialog, AI-generated' }),
      ).toBeInTheDocument();
    });

    it('does not load a labeled image while watermark config is still loading', async () => {
      global.fetch = jest.fn(() => new Promise(() => undefined)) as typeof fetch;
      renderImage(
        <Image
          {...defaultProps}
          fileId="file-1"
          context={FileContext.image_generation}
          imagePath="/images/generated.png"
        />,
      );
      expect(screen.getByRole('img')).toHaveAttribute('src', '/images/generated.png');
      expect(screen.getByRole('img')).toHaveAttribute('alt', 'Test image');
    });

    it('does not load a labeled image when watermark config fails to load', async () => {
      global.fetch = jest.fn(async () => ({ ok: false, status: 500 }) as Response) as typeof fetch;
      renderImage(
        <Image
          {...defaultProps}
          fileId="file-1"
          context={FileContext.image_generation}
          imagePath="/images/generated.png"
        />,
      );
      await waitFor(() => {
        expect(global.fetch).toHaveBeenCalled();
      });
      expect(screen.getByRole('img')).toHaveAttribute('src', '/images/generated.png');
      expect(screen.getByRole('img')).toHaveAttribute('alt', 'Test image');
    });

    it('uses the chat language for the labeled image', async () => {
      const { initEnglish } = await import('../../../__fixtures__/i18n');
      const i18n = (await import('i18next')).default;
      await initEnglish();
      i18n.addResourceBundle('nl', 'translation', {}, true, true);
      await i18n.changeLanguage('nl');
      Object.defineProperty(window.navigator, 'language', { value: 'en-US', configurable: true });
      global.fetch = jest.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/config')) {
          return {
            ok: true,
            json: async () => ({
              watermark: {
                enabled: true,
                userConfigurable: true,
                defaultEnabled: true,
                languages: ['en', 'nl'],
                text: { en: 'AI-generated', nl: 'Gemaakt met AI' },
                position: 'bottom-right',
                size: 'large',
                language: 'auto',
                color: 'blackTransparent',
                includeMcp: false,
              },
            }),
          } as Response;
        }
        if (url.includes('/labeled')) {
          return {
            ok: true,
            blob: async () => new Blob(['labeled'], { type: 'image/png' }),
          } as Response;
        }
        return { ok: false, status: 404 } as Response;
      }) as typeof fetch;

      renderImage(
        <Image
          {...defaultProps}
          fileId="file-1"
          context={FileContext.image_generation}
          imagePath="/images/generated.png"
        />,
      );
      await waitFor(() => {
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('language=nl'),
          expect.anything(),
        );
      });
      await i18n.changeLanguage('en');
    });

    it('does not download the unlabeled original when labeled download fails', async () => {
      global.fetch = jest.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/config')) {
          return {
            ok: true,
            json: async () => ({
              watermark: {
                enabled: true,
                userConfigurable: true,
                defaultEnabled: true,
                languages: ['en'],
                text: 'AI-generated',
                position: 'bottom-right',
                size: 'large',
                language: 'en',
                color: 'whiteTransparent',
                includeMcp: false,
              },
            }),
          } as Response;
        }
        if (url.includes('/labeled')) {
          return { ok: false, status: 500 } as Response;
        }
        return {
          ok: true,
          blob: async () => new Blob(['original'], { type: 'image/png' }),
        } as Response;
      }) as typeof fetch;
      const saved: string[] = [];
      jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
        this: HTMLAnchorElement,
      ) {
        saved.push(this.href);
      });

      renderImage(
        <Image
          {...defaultProps}
          fileId="file-1"
          context={FileContext.image_generation}
          imagePath="/images/generated.png"
        />,
      );
      await waitFor(() => {
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/labeled'),
          expect.anything(),
        );
      });
      fireEvent.click(screen.getByRole('button'));
      fireEvent.click(screen.getByText('Save'));

      await waitFor(() => {
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/labeled'),
          expect.anything(),
        );
      });
      expect(saved).toEqual([]);
    });
  });
});
