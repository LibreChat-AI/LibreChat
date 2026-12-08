import React from 'react';
import { renderHook } from '@testing-library/react';
import { EModelEndpoint } from 'librechat-data-provider';
import type { LocalizedLocaleInput, TModelSpec } from 'librechat-data-provider';
import { ChatSettingsContext, defaultChatSettings } from '~/Providers/ChatSettingsContext';
import useMentions from '../useMentions';

const mockLocalizedSpecs: TModelSpec[] = [
  {
    name: 'smart-assistant',
    label: { en: 'Smart Assistant', de: 'Intelligenter Assistent' },
    description: { en: 'Best for reasoning', de: 'Ideal zum Nachdenken' },
    preset: { endpoint: EModelEndpoint.openAI, model: 'gpt-4o' },
  },
];

jest.mock('~/data-provider', () => ({
  useGetPresetsQuery: () => ({ data: [], isLoading: false }),
  useGetEndpointsQuery: (opts?: { select?: (d: Record<string, unknown>) => unknown }) => ({
    data: opts?.select ? opts.select({}) : {},
    isLoading: false,
  }),
  useListAgentsQuery: () => ({ data: { data: [] }, isLoading: false }),
  useModelCatalog: () => ({ data: {}, isLoading: false }),
  useGetStartupConfig: () => ({
    data: {
      interface: { modelSelect: true, presets: false },
      modelSpecs: { list: mockLocalizedSpecs },
    },
    isLoading: false,
  }),
}));

jest.mock('~/hooks/Agents/specs', () => ({
  __esModule: true,
  default: () => mockLocalizedSpecs,
}));

jest.mock('~/hooks/Assistants/useAssistantListMap', () => ({
  __esModule: true,
  default: () => ({}),
}));

jest.mock('~/hooks/useCatalogWarmup', () => ({
  useCatalogReady: () => false,
}));

jest.mock('~/hooks/Roles/useHasAccess', () => ({
  __esModule: true,
  default: () => false,
}));

jest.mock('~/components/Endpoints', () => ({
  EndpointIcon: () => null,
}));

describe('useMentions localized modelSpecs', () => {
  it('resolves localized label and description from host ChatSettingsContext lang', () => {
    let currentLang: LocalizedLocaleInput = 'de-DE';
    const Wrapper = ({ children }: { children: React.ReactNode }) => (
      <ChatSettingsContext.Provider value={{ ...defaultChatSettings, lang: currentLang }}>
        {children}
      </ChatSettingsContext.Provider>
    );

    const { result, rerender } = renderHook(
      () => useMentions({ assistantMap: {}, includeAssistants: false }),
      { wrapper: Wrapper },
    );

    const specOption = result.current.options.find(
      (opt) => opt.type === 'modelSpec' && opt.value === 'smart-assistant',
    );
    expect(specOption?.label).toBe('Intelligenter Assistent');
    expect(specOption?.description).toBe('Ideal zum Nachdenken');

    currentLang = 'en-US';
    rerender();

    const updatedOption = result.current.options.find(
      (opt) => opt.type === 'modelSpec' && opt.value === 'smart-assistant',
    );
    expect(updatedOption?.label).toBe('Smart Assistant');
    expect(updatedOption?.description).toBe('Best for reasoning');
  });
});
