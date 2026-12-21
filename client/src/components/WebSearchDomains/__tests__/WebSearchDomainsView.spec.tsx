import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { ToastProvider } from '@librechat/client';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import type { TTspiWebDomainsResponse } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import WebSearchDomainsView, { domainRows } from '../WebSearchDomainsView';
import { webDomainErrorKey } from '../errors';

let mockRole: string | undefined = 'clinician';
let mockData: TTspiWebDomainsResponse | undefined;
let mockQueryState: { isLoading?: boolean; isError?: boolean; error?: unknown } = {};
const mockAdd = jest.fn();
const mockUpdate = jest.fn();
const mockQueryEnabled = jest.fn();

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key} ${JSON.stringify(vars)}` : key,
  useAuthContext: () => ({ user: { id: 'u-1', tspiRole: mockRole } }),
  useDocumentTitle: () => undefined,
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));

jest.mock('~/components/Chat/Menus/OpenSidebar', () => () => null);

jest.mock('~/data-provider', () => ({
  useTspiWebDomainsQuery: (enabled: boolean) => {
    mockQueryEnabled(enabled);
    return { data: mockData, isFetching: false, refetch: jest.fn(), ...mockQueryState };
  },
  useAddTspiWebDomainMutation: () => ({ mutateAsync: mockAdd, isLoading: false }),
  useUpdateTspiWebDomainMutation: () => ({ mutateAsync: mockUpdate, isLoading: false }),
}));

const Wrapper = ({ children }: { children: ReactNode }) =>
  createElement(MemoryRouter, null, createElement(ToastProvider, null, children));

const DEFAULTS: TTspiWebDomainsResponse = {
  domains: [],
  effective: ['who.int', 'nice.org.uk'],
  source: 'environment',
  environmentDefault: ['who.int', 'nice.org.uk'],
  webSearchEnabled: true,
  siteSearchEnabled: true,
};

const MANAGED: TTspiWebDomainsResponse = {
  ...DEFAULTS,
  source: 'database',
  effective: ['who.int'],
  domains: [
    { id: 'd-1', domain: 'who.int', label: 'WHO', active: true, rowVersion: 1, updatedAt: null },
    { id: 'd-2', domain: 'fda.gov', label: null, active: false, rowVersion: 2, updatedAt: null },
  ],
};

beforeEach(() => {
  mockRole = 'clinician';
  mockData = DEFAULTS;
  mockQueryState = {};
  mockAdd.mockReset().mockResolvedValue({ domain: 'fda.gov' });
  mockUpdate.mockReset().mockResolvedValue({ domain: 'who.int', active: false });
  mockQueryEnabled.mockReset();
});

describe('domainRows', () => {
  it('lists the server defaults while nothing is managed', () => {
    expect(domainRows(DEFAULTS)).toEqual([
      { domain: 'who.int', label: null, active: true, isDefault: true },
      { domain: 'nice.org.uk', label: null, active: true, isDefault: true },
    ]);
  });

  it('lists managed sites, active and disabled', () => {
    expect(domainRows(MANAGED).map((r) => [r.domain, r.active, r.isDefault])).toEqual([
      ['who.int', true, false],
      ['fda.gov', false, false],
    ]);
  });
});

describe('WebSearchDomainsView', () => {
  it('shows the defaults with a notice that they are in use', () => {
    render(<WebSearchDomainsView />, { wrapper: Wrapper });
    expect(screen.getByText('who.int')).toBeInTheDocument();
    expect(screen.getByText('com_tspi_web_domains_using_defaults')).toBeInTheDocument();
    expect(screen.getAllByText('com_tspi_web_domains_default')).toHaveLength(2);
    expect(mockQueryEnabled).toHaveBeenCalledWith(true);
  });

  it('adds a site with its optional name', async () => {
    const user = userEvent.setup();
    render(<WebSearchDomainsView />, { wrapper: Wrapper });
    const add = screen.getByRole('button', { name: 'com_tspi_web_domains_add' });
    expect(add).toBeDisabled();
    await user.type(screen.getByLabelText('com_tspi_web_domains_domain'), ' fda.gov ');
    await user.type(screen.getByLabelText('com_tspi_web_domains_label'), 'FDA');
    await user.click(add);
    expect(mockAdd).toHaveBeenCalledWith({ domain: 'fda.gov', label: 'FDA' });
    expect(screen.getByLabelText('com_tspi_web_domains_domain')).toHaveValue('');
  });

  it('disables and re-enables a site by name', async () => {
    const user = userEvent.setup();
    mockData = MANAGED;
    render(<WebSearchDomainsView />, { wrapper: Wrapper });
    await user.click(
      screen.getByRole('switch', {
        name: 'com_tspi_web_domains_disable_site {"domain":"who.int"}',
      }),
    );
    expect(mockUpdate).toHaveBeenCalledWith({ domain: 'who.int', update: { active: false } });
    await user.click(
      screen.getByRole('switch', { name: 'com_tspi_web_domains_enable_site {"domain":"fda.gov"}' }),
    );
    expect(mockUpdate).toHaveBeenLastCalledWith({ domain: 'fda.gov', update: { active: true } });
  });

  it('says when every managed site is disabled', () => {
    mockData = {
      ...MANAGED,
      source: 'environment',
      domains: MANAGED.domains.map((d) => ({ ...d, active: false })),
    };
    render(<WebSearchDomainsView />, { wrapper: Wrapper });
    expect(screen.getByText('com_tspi_web_domains_all_disabled')).toBeInTheDocument();
  });

  it('warns when web search or the site search is off', () => {
    mockData = { ...DEFAULTS, webSearchEnabled: false };
    const { unmount } = render(<WebSearchDomainsView />, { wrapper: Wrapper });
    expect(screen.getByText('com_tspi_web_domains_search_off')).toBeInTheDocument();
    unmount();
    mockData = { ...DEFAULTS, siteSearchEnabled: false };
    render(<WebSearchDomainsView />, { wrapper: Wrapper });
    expect(screen.getByText('com_tspi_web_domains_site_search_off')).toBeInTheDocument();
  });

  it('shows a loading and an error state', () => {
    mockData = undefined;
    mockQueryState = { isLoading: true };
    const { unmount } = render(<WebSearchDomainsView />, { wrapper: Wrapper });
    expect(screen.getByText('com_tspi_web_domains_loading')).toBeInTheDocument();
    unmount();
    mockQueryState = { isError: true, error: { response: { data: { error: 'FORBIDDEN' } } } };
    render(<WebSearchDomainsView />, { wrapper: Wrapper });
    expect(screen.getByRole('alert')).toHaveTextContent('com_tspi_web_domains_error_forbidden');
  });

  it.each(['patient', 'clinic_staff', 'auditor', undefined])(
    'sends %s back to a new chat without loading the list',
    (role) => {
      mockRole = role;
      render(<WebSearchDomainsView />, { wrapper: Wrapper });
      expect(screen.queryByText('com_tspi_web_domains_title')).not.toBeInTheDocument();
      expect(mockQueryEnabled).toHaveBeenCalledWith(false);
    },
  );
});

describe('webDomainErrorKey', () => {
  it.each([
    ['WORKFLOW_CONFLICT', 'com_tspi_web_domains_error_exists'],
    ['VALIDATION_FAILED', 'com_tspi_web_domains_error_invalid'],
    ['invalid_domain', 'com_tspi_web_domains_error_invalid'],
    ['FORBIDDEN', 'com_tspi_web_domains_error_forbidden'],
    ['something_else', 'com_tspi_web_domains_error_generic'],
  ])('maps %s', (code, key) => {
    expect(webDomainErrorKey({ response: { data: { error: code } } })).toBe(key);
  });

  it('falls back for a network error', () => {
    expect(webDomainErrorKey(new Error('boom'))).toBe('com_tspi_web_domains_error_generic');
  });
});
