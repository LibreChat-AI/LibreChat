import type { AppConfig } from '@librechat/data-schemas';
import { resolveHandoffCapability } from './handoffHttp';

describe('resolveHandoffCapability', () => {
  const resolve = (config: Partial<AppConfig>) => resolveHandoffCapability(config as AppConfig);

  it('offers the handoff when it is turned on', () => {
    expect(resolve({ config: { sessionHandoff: true } })).toEqual({ sessionHandoff: true });
    expect(resolve({ config: {} })).toEqual({});
  });

  it('keeps offering it beside assistant text protection, which admits the copied turn', () => {
    const outputProtection = { assistantText: {} };
    expect(resolve({ config: { sessionHandoff: true, outputProtection } })).toEqual({
      sessionHandoff: true,
    });
  });

  it('withholds it when the turn on the copied chat would be refused', () => {
    const outputProtection = { toolText: {} };
    expect(resolve({ config: { sessionHandoff: true, outputProtection } })).toEqual({});
    expect(
      resolve({ config: { sessionHandoff: true }, modelSpecs: { enforce: true, list: [] } }),
    ).toEqual({});
  });
});
