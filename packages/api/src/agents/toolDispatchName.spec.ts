import { TOOL_DISPATCHER_NAME as sdkName } from '@librechat/agents';
import { TOOL_DISPATCHER_NAME as clientName } from 'librechat-data-provider';
import { hasSdkToolDispatcher } from './turnContext/tools';

describe('dispatcher tool name', () => {
  it('matches the installed agents SDK export and enables hasSdkToolDispatcher', () => {
    expect(clientName).toBe('call_tool');
    expect(sdkName).toBe(clientName);
    expect(hasSdkToolDispatcher()).toBe(true);
  });
});
