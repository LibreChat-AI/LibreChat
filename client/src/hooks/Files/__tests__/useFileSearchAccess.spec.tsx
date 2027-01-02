import { renderHook } from '@testing-library/react';
import type { TModelSpec } from 'librechat-data-provider';
import useFileSearchAccess from '../useFileSearchAccess';

let mockPermitted = true;
let mockSpec: Partial<TModelSpec>;
jest.mock('~/hooks/Roles/useHasAccess', () => ({
  __esModule: true,
  default: () => mockPermitted,
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({
    data: { modelSpecs: { list: [{ name: 'spec', ...mockSpec }] } },
  }),
}));

describe('useFileSearchAccess', () => {
  it.each<[string, boolean, Partial<TModelSpec>, string | undefined, boolean]>([
    ['a role that may search', true, {}, undefined, true],
    ['a role that may not', false, {}, undefined, false],
    ['a spec that is off and hides the switch', true, off(true), undefined, false],
    ['a spec that is off and shows it', true, off(false), undefined, true],
    ['a saved agent, whose own tools decide', true, off(true), 'agent_saved', true],
  ])('%s', (_label, permitted, spec, agentId, expected) => {
    mockPermitted = permitted;
    mockSpec = spec;
    expect(renderHook(() => useFileSearchAccess(agentId, 'spec')).result.current).toBe(expected);
  });
});

function off(hideBadgeRow: boolean): Partial<TModelSpec> {
  return { fileSearch: false, hideBadgeRow };
}
