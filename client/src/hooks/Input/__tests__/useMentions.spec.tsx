import React from 'react';
import { RecoilRoot, useSetRecoilState } from 'recoil';
import { renderHook, act } from '@testing-library/react';
import { EModelEndpoint } from 'librechat-data-provider';
import type { TModelSpec } from 'librechat-data-provider';
import useMentions from '../useMentions';
import store from '~/store';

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

describe('useMentions localized modelSpecs', () => {
  it('resolves localized label and description for modelSpec mentions and updates with language', () => {
    const { result } = renderHook(
      () => ({
        mentions: useMentions({ assistantMap: {}, includeAssistants: false }),
        setLang: useSetRecoilState(store.lang),
      }),
      { wrapper: createWrapper('de-DE') },
    );

    const specOption = result.current.mentions.options.find(
      (opt) => opt.type === 'modelSpec' && opt.value === 'smart-assistant',
    );
    expect(specOption?.label).toBe('Intelligenter Assistent');
    expect(specOption?.description).toBe('Ideal zum Nachdenken');

    act(() => {
      result.current.setLang('en-US');
    });

    const updatedOption = result.current.mentions.options.find(
      (opt) => opt.type === 'modelSpec' && opt.value === 'smart-assistant',
    );
    expect(updatedOption?.label).toBe('Smart Assistant');
    expect(updatedOption?.description).toBe('Best for reasoning');
  });
});
