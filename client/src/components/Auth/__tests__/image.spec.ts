import { act, renderHook } from '@testing-library/react';
import type { SyntheticEvent } from 'react';
import { normalizeAuthImageSrc, useAuthImage } from '../image';

const makeErrorEvent = (srcAttr: string | null) =>
  ({
    currentTarget: {
      getAttribute: (name: string) => (name === 'src' ? srcAttr : null),
    },
  }) as unknown as SyntheticEvent<HTMLImageElement>;

describe('normalizeAuthImageSrc', () => {
  test.each([
    ['assets/logo.svg', 'assets/logo.svg'],
    ['  /assets/logo.svg  ', '/assets/logo.svg'],
    ['https://cdn.example.com/oidc.png', 'https://cdn.example.com/oidc.png'],
    ['http://localhost:3080/logo.png', 'http://localhost:3080/logo.png'],
    ['blob:https://example.com/1234', 'blob:https://example.com/1234'],
    ['data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='],
    ['data:image/png;base64,iVBORw0KGgo=', 'data:image/png;base64,iVBORw0KGgo='],
    ['./dir/a:b.png', './dir/a:b.png'],
  ])('accepts valid image source %s', (input, expected) => {
    expect(normalizeAuthImageSrc(input)).toBe(expected);
  });

  test.each([
    undefined,
    null,
    '',
    '   ',
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'data:text/html,<svg/onload=alert(1)>',
    'vbscript:msgbox(1)',
  ])('rejects empty or unsafe source %p', (input) => {
    expect(normalizeAuthImageSrc(input)).toBeNull();
  });
});

describe('useAuthImage', () => {
  test('switches to fallback on error, recovers on source change, and retries if returning to the prior URL', () => {
    const { result, rerender } = renderHook(
      ({ src }: { src?: string | null }) => useAuthImage(src),
      {
        initialProps: { src: 'https://cdn.example.com/v1.png' },
      },
    );

    expect(result.current.showImage).toBe(true);
    expect(result.current.src).toBe('https://cdn.example.com/v1.png');

    act(() => {
      result.current.onError(makeErrorEvent('https://cdn.example.com/v1.png'));
    });
    expect(result.current.showImage).toBe(false);

    rerender({ src: 'https://cdn.example.com/v2.png' });
    expect(result.current.showImage).toBe(true);
    expect(result.current.src).toBe('https://cdn.example.com/v2.png');

    rerender({ src: 'https://cdn.example.com/v1.png' });
    expect(result.current.showImage).toBe(true);
  });

  test('ignores stale async error callbacks from a superseded source', () => {
    const { result, rerender } = renderHook(
      ({ src }: { src?: string | null }) => useAuthImage(src),
      {
        initialProps: { src: 'https://cdn.example.com/old.png' },
      },
    );

    const staleOnError = result.current.onError;

    rerender({ src: 'https://cdn.example.com/new.png' });
    expect(result.current.showImage).toBe(true);

    act(() => {
      staleOnError(makeErrorEvent('https://cdn.example.com/old.png'));
      result.current.onError(makeErrorEvent('https://cdn.example.com/old.png'));
    });

    expect(result.current.showImage).toBe(true);
  });
});
