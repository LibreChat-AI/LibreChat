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
  beforeEach(() => {
    localStorage.clear();
  });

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

  it('resolves auto language using navigator.language including normalized Chinese locales', () => {
    const originalLanguage = navigator.language;
    try {
      Object.defineProperty(navigator, 'language', { value: 'fr-FR', configurable: true });
      const { result: frResult } = renderHook(() => useLocalizedConfig(), {
        wrapper: createWrapper('auto'),
      });
      expect(
        frResult.current(
          { en: 'Smart Assistant', fr: 'Assistant intelligent', de: 'Intelligenter Assistent' },
          'fallback',
        ),
      ).toBe('Assistant intelligent');

      Object.defineProperty(navigator, 'language', { value: 'zh-TW', configurable: true });
      const { result: twResult } = renderHook(() => useLocalizedConfig(), {
        wrapper: createWrapper('auto'),
      });
      expect(twResult.current({ 'zh-Hant': '智慧助手', en: 'Smart Assistant' }, 'fallback')).toBe(
        '智慧助手',
      );
      expect(
        twResult.current(
          { 'zh-TW': '台灣助手', 'zh-Hant': '智慧助手', en: 'Smart Assistant' },
          'fallback',
        ),
      ).toBe('台灣助手');

      Object.defineProperty(navigator, 'language', { value: 'zh-CN', configurable: true });
      const { result: cnResult } = renderHook(() => useLocalizedConfig(), {
        wrapper: createWrapper('auto'),
      });
      expect(cnResult.current({ 'zh-Hans': '智能助手', en: 'Smart Assistant' }, 'fallback')).toBe(
        '智能助手',
      );

      Object.defineProperty(navigator, 'language', { value: 'ms-MY', configurable: true });
      const { result: msResult } = renderHook(() => useLocalizedConfig(), {
        wrapper: createWrapper('auto'),
      });
      expect(msResult.current({ ms: 'Pembantu Pintar', en: 'Smart Assistant' }, 'fallback')).toBe(
        'Pembantu Pintar',
      );
    } finally {
      Object.defineProperty(navigator, 'language', {
        value: originalLanguage,
        configurable: true,
      });
    }
  });
});
