import { AgentCapabilities, exhibitsConfigSchema } from 'librechat-data-provider';
import { MARKER_CAPABILITY_GATES, resolveMarkerTools } from './markers';

describe('resolveMarkerTools', () => {
  const { agent_builder, artifact_tools } = AgentCapabilities;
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
    });
  });

  it('leaves an agent without markers alone', () => {
    const checkCapability = jest.fn(() => true);
    const result = resolve({ tools: ['web_search'], checkCapability });
    expect(result).toEqual({
      tools: ['web_search'],
      agentBuilderEnabled: false,
      artifactToolsEnabled: false,
    });
    expect(checkCapability).not.toHaveBeenCalled();
  });

  it('names the capability of each marker, so that a disabled one costs no role read', () => {
    expect(MARKER_CAPABILITY_GATES).toEqual({ agent_builder, artifact_tools });
  });
});
