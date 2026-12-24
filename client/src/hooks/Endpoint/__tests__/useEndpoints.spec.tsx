import { act, renderHook } from '@testing-library/react';
import { EModelEndpoint } from 'librechat-data-provider';
import type { Agent, TEndpointsConfig } from 'librechat-data-provider';
import { useEndpoints } from '../useEndpoints';
import i18n from '~/locales/i18n';

const mockEndpoints = [EModelEndpoint.agents, EModelEndpoint.openAI];

jest.mock('~/data-provider', () => ({
  useGetEndpointsQuery: () => ({ data: mockEndpoints }),
  useModelCatalog: () => ({ data: { openAI: ['gpt-4o'] }, endpointQueries: {} }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: jest.requireActual('~/hooks/useLocalize').default,
  useHasAccess: () => true,
  useShowMarketplace: () => false,
}));

const endpointsConfig: TEndpointsConfig = { agents: { order: 0 }, openAI: { order: 1 } };
const agents = [{ id: 'agent_1', name: 'Research' } as Agent];

afterAll(async () => {
  await i18n.changeLanguage('en');
});

it('names the agents group in the interface language and leaves brand names alone', async () => {
  i18n.addResourceBundle('de', 'translation', { com_endpoint_my_agents: 'Meine Agenten' }, true);
  const { result, rerender } = renderHook(() =>
    useEndpoints({ agents, endpointsConfig, startupConfig: undefined }),
  );
  const labels = () => result.current.mappedEndpoints.map((endpoint) => endpoint.label);
  expect(labels()).toEqual(['My Agents', 'OpenAI']);

  await act(async () => {
    await i18n.changeLanguage('de');
  });
  rerender();

  expect(labels()).toEqual(['Meine Agenten', 'OpenAI']);
});
