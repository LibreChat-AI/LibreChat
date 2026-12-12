import { FileSources } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import { sessionWritePolicyAllows } from './send';
import { START_SESSION } from './contract';

const config: AppConfig = { config: {}, fileStrategy: FileSources.local, imageOutputType: 'png' };

describe('session write policy', () => {
  it('requires explicit session send enablement at admission and revalidation', () => {
    expect(sessionWritePolicyAllows(config)).toBe(false);
    expect(
      sessionWritePolicyAllows({ ...config, endpoints: { agents: { sessionSend: false } } }),
    ).toBe(false);
    expect(
      sessionWritePolicyAllows({ ...config, endpoints: { agents: { sessionSend: true } } }),
    ).toBe(true);
  });

  it('does not change the independent session start default', () => {
    expect(sessionWritePolicyAllows(config, START_SESSION)).toBe(true);
  });
});
