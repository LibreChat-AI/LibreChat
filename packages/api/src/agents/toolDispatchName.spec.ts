import * as agentsSdk from '@librechat/agents';
import { TOOL_DISPATCHER_NAME as clientName } from 'librechat-data-provider';

describe('dispatcher tool name', () => {
  it('matches the agents SDK export when installed', () => {
    const sdkName = (agentsSdk as { TOOL_DISPATCHER_NAME?: unknown }).TOOL_DISPATCHER_NAME;
    expect(clientName).toBe('call_tool');
    if (typeof sdkName === 'string') {
      expect(clientName).toBe(sdkName);
    }
  });
});
