import { renderHook } from '@testing-library/react';
import type { TInterfaceConfig, TEndpointsConfig } from 'librechat-data-provider';
import useSideNavLinks from '../useSideNavLinks';

const mockNavigate = jest.fn();
let mockRole = 'USER';
let mockScheduleUse = true;
let mockEventUse = false;
let mockEventsOn = false;

jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => mockNavigate,
}));
jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: { role: mockRole } }),
  useAgentCapabilities: () => ({ skillsEnabled: false }),
  useMCPServerManager: () => ({ availableMCPServers: [] }),
  useGetAgentsConfig: () => ({ agentsConfig: undefined }),
  useHasAccess: ({ permissionType }: { permissionType: string }) => {
    if (permissionType === 'SCHEDULES') return mockScheduleUse;
    if (permissionType === 'AGENT_EVENTS') return mockEventUse;
    return false;
  },
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { agentEventsEnabled: mockEventsOn } }),
}));
jest.mock('~/components/Prompts', () => ({ PromptsAccordion: () => null }));
jest.mock('~/components/Skills', () => ({ SkillsAccordion: () => null }));
jest.mock('~/lib/assets/lazy', () => ({ lazyWithRecovery: () => () => null }));

function links(schedules: TInterfaceConfig['schedules'] = true) {
  const { result } = renderHook(() =>
    useSideNavLinks({
      keyProvided: true,
      endpoint: undefined,
      endpointType: undefined,
      interfaceConfig: { schedules } as TInterfaceConfig,
      endpointsConfig: {} as TEndpointsConfig,
      includeHidePanel: false,
    }),
  );
  return result.current;
}

beforeEach(() => {
  mockNavigate.mockClear();
  mockRole = 'USER';
  mockScheduleUse = true;
  mockEventUse = false;
  mockEventsOn = false;
});

describe('useSideNavLinks', () => {
  it('mounts the Automations side panel in place of the retired Schedules panel', () => {
    const all = links();
    expect(all.some((link) => link.id === 'schedules')).toBe(false);
    const automations = all.find((link) => link.id === 'automations');
    expect(automations?.title).toBe('com_ui_automations');
    expect(automations?.Component).toBeDefined();
    expect(automations?.navigates).toBeUndefined();
    expect(automations?.onClick).toBeUndefined();
  });

  it('offers Automations for events alone where the deployment runs them', () => {
    mockScheduleUse = false;
    mockEventUse = true;
    mockEventsOn = true;
    expect(links().some((link) => link.id === 'automations')).toBe(true);
  });

  it('offers no Automations where neither schedules nor events can be used', () => {
    mockEventUse = true;
    expect(links(false).some((link) => link.id === 'automations')).toBe(false);
    mockScheduleUse = false;
    mockEventsOn = true;
    mockEventUse = false;
    expect(links().some((link) => link.id === 'automations')).toBe(false);
  });

  it('only offers the usage panel to admins alongside Automations', () => {
    expect(links().some((link) => link.id === 'usage')).toBe(false);
    mockRole = 'ADMIN';
    const all = links();
    expect(all.find((link) => link.id === 'usage')?.Component).toBeDefined();
    expect(all.some((link) => link.id === 'automations')).toBe(true);
  });
});
