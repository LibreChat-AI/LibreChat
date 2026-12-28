import { act } from '@testing-library/react';
import { renderHook } from '@testing-library/react';
import { useMCPIconMap, useMCPServerNames, useMCPTitleMap } from '../useMCPIconMap';
import { activateCatalog, resetCatalogWarmup } from '../../useCatalogWarmup';

const mockUseMCPServersQuery = jest.fn();
jest.mock('~/data-provider', () => ({
  useMCPServersQuery: (config: unknown) => mockUseMCPServersQuery(config),
}));

describe('useMCPIconMap', () => {
  beforeEach(() => {
    resetCatalogWarmup();
    mockUseMCPServersQuery.mockReturnValue({ data: undefined });
    mockUseMCPServersQuery.mockClear();
  });

  it('keeps the servers query disabled until warmup releases the catalog', () => {
    renderHook(() => {
      useMCPIconMap();
      useMCPServerNames();
    });

    expect(mockUseMCPServersQuery).toHaveBeenCalledWith({ enabled: false });
  });

  it('enables the servers query once the catalog is active', () => {
    renderHook(() => {
      useMCPIconMap();
      useMCPServerNames();
    });
    expect(mockUseMCPServersQuery).toHaveBeenLastCalledWith({ enabled: false });

    act(() => {
      activateCatalog('mcpServers');
    });

    expect(mockUseMCPServersQuery).toHaveBeenLastCalledWith({ enabled: true });
  });

  it('maps server display titles by raw and normalized keys and falls back to the key when blank', () => {
    activateCatalog('mcpServers');
    mockUseMCPServersQuery.mockReturnValue({
      data: {
        'github-prod': { title: 'GitHub' },
        'My Jira': { title: '  Company Jira  ' },
        'blank-title': { title: '   ' },
        'no-title': {},
      },
    });

    const { result } = renderHook(() => useMCPTitleMap());

    expect(result.current.get('github-prod')).toBe('GitHub');
    expect(result.current.get('My Jira')).toBe('Company Jira');
    expect(result.current.get('My_Jira')).toBe('Company Jira');
    expect(result.current.get('blank-title')).toBe('blank-title');
    expect(result.current.get('no-title')).toBe('no-title');
  });
});
