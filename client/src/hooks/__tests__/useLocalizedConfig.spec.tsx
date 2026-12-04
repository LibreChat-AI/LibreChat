import React from 'react';
import { RecoilRoot, useSetRecoilState } from 'recoil';
import { renderHook, act } from '@testing-library/react';
import useLocalizedConfig from '../useLocalizedConfig';
import store from '~/store';

const createWrapper = (initialLang: string) => {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <RecoilRoot
        initializeState={({ set }) => {
          set(store.lang, initialLang);
        }}
      >
        {children}
      </RecoilRoot>
    );
  };
};

describe('useLocalizedConfig', () => {
  it('resolves localized objects for the active Recoil language and updates on language change', () => {
    const { result } = renderHook(
      () => ({
        getLocalizedValue: useLocalizedConfig(),
        setLang: useSetRecoilState(store.lang),
      }),
      { wrapper: createWrapper('de-DE') },
    );

    const localized = { en: 'Smart Assistant', de: 'Intelligenter Assistent' };
    expect(result.current.getLocalizedValue(localized, 'fallback')).toBe('Intelligenter Assistent');

    const firstResolver = result.current.getLocalizedValue;
    act(() => {
      result.current.setLang('de-DE');
    });
    expect(result.current.getLocalizedValue).toBe(firstResolver);

    act(() => {
      result.current.setLang('fr-FR');
    });
    expect(result.current.getLocalizedValue).not.toBe(firstResolver);
    expect(result.current.getLocalizedValue(localized, 'fallback')).toBe('Smart Assistant');
  });

  it('resolves auto language using navigator.language', () => {
    const originalLanguage = navigator.language;
    Object.defineProperty(navigator, 'language', { value: 'fr-FR', configurable: true });
    try {
      const { result } = renderHook(() => useLocalizedConfig(), {
        wrapper: createWrapper('auto'),
      });
      expect(
        result.current(
          { en: 'Smart Assistant', fr: 'Assistant intelligent', de: 'Intelligenter Assistent' },
          'fallback',
        ),
      ).toBe('Assistant intelligent');
    } finally {
      Object.defineProperty(navigator, 'language', {
        value: originalLanguage,
        configurable: true,
      });
    }
  });
});
