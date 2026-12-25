import { AgentCapabilities, exhibitsConfigSchema } from 'librechat-data-provider';
import { MARKER_CAPABILITY_GATES, resolveMarkerTools } from './markers';

describe('resolveMarkerTools', () => {
  const { agent_builder, artifact_tools, schedule, subscribe } = AgentCapabilities;
  const tools = ['web_search', artifact_tools, 'calculator', agent_builder];
  const exhibits = exhibitsConfigSchema.parse({
    enabled: true,
    origin: { url: 'https://artifacts.example.com' },
  });

  const resolve = (changes: Partial<Parameters<typeof resolveMarkerTools>[0]> = {}) =>
    resolveMarkerTools({
      tools,
      config: { exhibits },
      checkCapability: () => true,
      canUseTool: () => true,
      filter: (tool) => tool !== 'calculator',
      ...changes,
    });

  it('keeps both markers in order', () => {
    expect(resolve()).toEqual({
      tools: ['web_search', artifact_tools, agent_builder],
      agentBuilderEnabled: true,
      artifactToolsEnabled: true,
      scheduleToolsEnabled: false,
      subscribeToolsEnabled: false,
    });
  });

  it.each([
    ['the capability is off', { checkCapability: (name: string) => name !== artifact_tools }],
    ['the role may not use it', { canUseTool: (name: string) => name !== artifact_tools }],
    ['nothing is configured', { config: undefined }],
    ['the library is off', { config: { exhibits: { ...exhibits, enabled: false } } }],
    ['there is no origin', { config: { exhibits: { ...exhibits, origin: undefined } } }],
  ])('drops only the artifact marker when %s', (_case, changes) => {
    expect(resolve(changes)).toEqual({
      tools: ['web_search', agent_builder],
      agentBuilderEnabled: true,
      artifactToolsEnabled: false,
      scheduleToolsEnabled: false,
      subscribeToolsEnabled: false,
    });
  });

  it.each([
    ['is on', { interfaceConfig: { schedules: true } }, undefined, true],
    ['is not configured', {}, undefined, false],
    ['is off', { interfaceConfig: { schedules: false } }, undefined, false],
    ['may not be used', { interfaceConfig: { schedules: { use: false } } }, undefined, false],
    ['has no capability', { interfaceConfig: { schedules: true } }, schedule, false],
  ])('keeps the schedule marker when schedules: %s', (_case, config, off, isKept) => {
    const result = resolve({
      tools: [schedule],
      config: config as never,
      checkCapability: (name: string) => name !== off,
    });
    expect(result).toMatchObject({
      tools: isKept ? [schedule] : [],
      scheduleToolsEnabled: isKept,
    });
  });

  it.each([
    ['are on', { enabled: true }, undefined, true],
    ['are off', { enabled: false }, undefined, false],
    ['are not configured', undefined, undefined, false],
    ['have no capability', { enabled: true }, subscribe, false],
  ])('keeps the subscribe marker when events: %s', (_case, events, off, isKept) => {
    const result = resolve({
      tools: [subscribe],
      config: { endpoints: { agents: { events } } } as never,
      checkCapability: (name: string) => name !== off,
    });
    expect(result).toMatchObject({
      tools: isKept ? [subscribe] : [],
      subscribeToolsEnabled: isKept,
    });
  });

  it('leaves an agent without markers alone', () => {
    const checkCapability = jest.fn(() => true);
    const result = resolve({ tools: ['web_search'], checkCapability });
    expect(result).toEqual({
      tools: ['web_search'],
      agentBuilderEnabled: false,
      artifactToolsEnabled: false,
      scheduleToolsEnabled: false,
      subscribeToolsEnabled: false,
    });
    expect(checkCapability).not.toHaveBeenCalled();
  });

  it('names the capability of each marker, so that a disabled one costs no role read', () => {
    expect(MARKER_CAPABILITY_GATES).toEqual({
      agent_builder,
      artifact_tools,
      schedule,
      subscribe,
    });
  });
});
