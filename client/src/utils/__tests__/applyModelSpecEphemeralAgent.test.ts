import { Constants, LocalStorageKeys } from 'librechat-data-provider';
import type { TModelSpec, TEphemeralAgent } from 'librechat-data-provider';
import { applyModelSpecEphemeralAgent } from '../endpoints';
import { setFileSearchChoice } from '../choices';
import { setTimestamp } from '../timestamps';

/**
 * Tests for applyModelSpecEphemeralAgent — the function responsible for
 * constructing the ephemeral agent state when navigating to a spec conversation.
 *
 * Desired behaviors:
 * - New conversations always get the admin's exact spec configuration
 * - Existing conversations merge per-conversation localStorage overrides on top of spec
 * - Cleared localStorage for existing conversations falls back to fresh spec config
 */

const createModelSpec = (overrides: Partial<TModelSpec> = {}): TModelSpec =>
  ({
    name: 'test-spec',
    label: 'Test Spec',
    preset: { endpoint: 'agents' },
    mcpServers: ['spec-server1'],
    webSearch: true,
    executeCode: true,
    fileSearch: false,
    artifacts: true,
    ...overrides,
  }) as TModelSpec;

/** Write a value + fresh timestamp to localStorage (simulates a user toggle) */
function writeToolToggle(storagePrefix: string, convoId: string, value: unknown): void {
  const key = `${storagePrefix}${convoId}`;
  localStorage.setItem(key, JSON.stringify(value));
  setTimestamp(key);
}

describe('applyModelSpecEphemeralAgent', () => {
  let updateEphemeralAgent: jest.Mock<void, [string, TEphemeralAgent | null]>;

  beforeEach(() => {
    localStorage.clear();
    updateEphemeralAgent = jest.fn();
  });

  describe('File Search nobody chose', () => {
    const convoId = 'convo-search';
    const apply = (fileSearch?: boolean) => {
      const modelSpec = createModelSpec({ fileSearch });
      applyModelSpecEphemeralAgent({ convoId, modelSpec, updateEphemeralAgent });
      return updateEphemeralAgent.mock.calls[0][1]?.file_search;
    };

    it.each([undefined, true, false])('keeps what the spec says: %s', (fileSearch) => {
      expect(apply(fileSearch)).toBe(fileSearch);
    });

    it('ignores a stored off without a choice, and keeps a chosen one', () => {
      writeToolToggle(LocalStorageKeys.LAST_FILE_SEARCH_TOGGLE_, convoId, false);
      expect(apply()).toBeUndefined();
      updateEphemeralAgent.mockClear();
      setFileSearchChoice(convoId, false);
      expect(apply()).toBe(false);
    });
  });

  // ─── New Conversations ─────────────────────────────────────────────

  describe('new conversations always get fresh admin spec config', () => {
    it('should apply exactly the admin-configured tools and MCP servers', () => {
      const modelSpec = createModelSpec({
        mcpServers: ['clickhouse', 'github'],
        executeCode: true,
        webSearch: false,
        fileSearch: true,
        artifacts: true,
      });

      applyModelSpecEphemeralAgent({
        convoId: null,
        modelSpec,
        updateEphemeralAgent,
      });

      expect(updateEphemeralAgent).toHaveBeenCalledWith(Constants.NEW_CONVO, {
        mcp: ['clickhouse', 'github'],
        execute_code: true,
        web_search: false,
        file_search: true,
        memory: false,
        skills: false,
        artifacts: 'default',
      });
    });

    it('should not read from localStorage even if stale values exist', () => {
      // Simulate stale localStorage from a previous session
      writeToolToggle(LocalStorageKeys.LAST_CODE_TOGGLE_, Constants.NEW_CONVO, false);
      writeToolToggle(LocalStorageKeys.LAST_WEB_SEARCH_TOGGLE_, Constants.NEW_CONVO, true);
      localStorage.setItem(
        `${LocalStorageKeys.LAST_MCP_}${Constants.NEW_CONVO}`,
        JSON.stringify(['stale-server']),
      );

      const modelSpec = createModelSpec({ executeCode: true, webSearch: false, mcpServers: [] });

      applyModelSpecEphemeralAgent({
        convoId: null,
        modelSpec,
        updateEphemeralAgent,
      });

      const agent = updateEphemeralAgent.mock.calls[0][1] as TEphemeralAgent;
      // Should be spec values, NOT localStorage values
      expect(agent.execute_code).toBe(true);
      expect(agent.web_search).toBe(false);
      expect(agent.mcp).toEqual([]);
    });

    it('should handle spec with no MCP servers', () => {
      const modelSpec = createModelSpec({ mcpServers: undefined });

      applyModelSpecEphemeralAgent({ convoId: null, modelSpec, updateEphemeralAgent });

      const agent = updateEphemeralAgent.mock.calls[0][1] as TEphemeralAgent;
      expect(agent.mcp).toEqual([]);
    });

    it('should honor the memory default from the spec', () => {
      const enabled = createModelSpec({ memory: true });
      applyModelSpecEphemeralAgent({ convoId: null, modelSpec: enabled, updateEphemeralAgent });
      expect((updateEphemeralAgent.mock.calls[0][1] as TEphemeralAgent).memory).toBe(true);

      updateEphemeralAgent.mockClear();

      const disabled = createModelSpec({ memory: false });
      applyModelSpecEphemeralAgent({ convoId: null, modelSpec: disabled, updateEphemeralAgent });
      expect((updateEphemeralAgent.mock.calls[0][1] as TEphemeralAgent).memory).toBe(false);
    });

    it('should map artifacts: true to "default" string', () => {
      const modelSpec = createModelSpec({ artifacts: true });

      applyModelSpecEphemeralAgent({ convoId: null, modelSpec, updateEphemeralAgent });

      const agent = updateEphemeralAgent.mock.calls[0][1] as TEphemeralAgent;
      expect(agent.artifacts).toBe('default');
    });

    it('should pass through artifacts string value directly', () => {
      const modelSpec = createModelSpec({ artifacts: 'custom-renderer' as any });

      applyModelSpecEphemeralAgent({ convoId: null, modelSpec, updateEphemeralAgent });

      const agent = updateEphemeralAgent.mock.calls[0][1] as TEphemeralAgent;
      expect(agent.artifacts).toBe('custom-renderer');
    });

    it('should not copy model spec subagents into client ephemeral agent state', () => {
      const subagents = { enabled: true, allowSelf: true, agent_ids: ['agent_private'] };
      const modelSpec = createModelSpec({ subagents });

      applyModelSpecEphemeralAgent({ convoId: null, modelSpec, updateEphemeralAgent });

      const agent = updateEphemeralAgent.mock.calls[0][1] as TEphemeralAgent;
      expect('subagents' in agent).toBe(false);
    });
  });

  // ─── Existing Conversations: Per-Conversation Persistence ──────────

  describe('existing conversations merge user overrides from localStorage', () => {
    const convoId = 'convo-abc-123';

    it('should preserve user tool modifications across navigation', () => {
      // User previously toggled off code execution and enabled file search
      writeToolToggle(LocalStorageKeys.LAST_CODE_TOGGLE_, convoId, false);
      writeToolToggle(LocalStorageKeys.LAST_FILE_SEARCH_TOGGLE_, convoId, true);

      const modelSpec = createModelSpec({
        executeCode: true,
        fileSearch: false,
        webSearch: true,
      });

      applyModelSpecEphemeralAgent({ convoId, modelSpec, updateEphemeralAgent });

      const agent = updateEphemeralAgent.mock.calls[0][1] as TEphemeralAgent;
      expect(agent.execute_code).toBe(false); // user override
      expect(agent.file_search).toBe(true); // user override
      expect(agent.web_search).toBe(true); // not overridden, spec value
    });

    it('should preserve user-added MCP servers across navigation', () => {
      // Spec has clickhouse, user also added github during the conversation
      localStorage.setItem(
        `${LocalStorageKeys.LAST_MCP_}${convoId}`,
        JSON.stringify(['clickhouse', 'github']),
      );

      const modelSpec = createModelSpec({ mcpServers: ['clickhouse'] });

      applyModelSpecEphemeralAgent({ convoId, modelSpec, updateEphemeralAgent });

      const agent = updateEphemeralAgent.mock.calls[0][1] as TEphemeralAgent;
      expect(agent.mcp).toEqual(['clickhouse', 'github']);
    });

    it('should preserve user-removed MCP servers (empty array) across navigation', () => {
      // User removed all MCP servers during the conversation
      localStorage.setItem(`${LocalStorageKeys.LAST_MCP_}${convoId}`, JSON.stringify([]));

      const modelSpec = createModelSpec({ mcpServers: ['clickhouse', 'github'] });

      applyModelSpecEphemeralAgent({ convoId, modelSpec, updateEphemeralAgent });

      const agent = updateEphemeralAgent.mock.calls[0][1] as TEphemeralAgent;
      expect(agent.mcp).toEqual([]);
    });

    it('should only override keys that exist in localStorage, leaving the rest as spec defaults', () => {
      // User only changed artifacts, nothing else
      writeToolToggle(LocalStorageKeys.LAST_ARTIFACTS_TOGGLE_, convoId, '');

      const modelSpec = createModelSpec({
        executeCode: true,
        webSearch: true,
        fileSearch: false,
        artifacts: true,
        mcpServers: ['server1'],
      });

      applyModelSpecEphemeralAgent({ convoId, modelSpec, updateEphemeralAgent });

      const agent = updateEphemeralAgent.mock.calls[0][1] as TEphemeralAgent;
      expect(agent.execute_code).toBe(true); // spec default (not in localStorage)
      expect(agent.web_search).toBe(true); // spec default
      expect(agent.file_search).toBe(false); // spec default
      expect(agent.artifacts).toBe(''); // user override
      expect(agent.mcp).toEqual(['server1']); // spec default (not in localStorage)
    });
  });

  // ─── Existing Conversations: Cleared localStorage ──────────────────

  describe('existing conversations with cleared localStorage get fresh spec config', () => {
    const convoId = 'convo-cleared-456';

    it('should fall back to pure spec values when localStorage is empty', () => {
      // localStorage.clear() was already called in beforeEach

      const modelSpec = createModelSpec({
        executeCode: true,
        webSearch: false,
        fileSearch: true,
        artifacts: true,
        mcpServers: ['server1', 'server2'],
      });

      applyModelSpecEphemeralAgent({ convoId, modelSpec, updateEphemeralAgent });

      expect(updateEphemeralAgent).toHaveBeenCalledWith(convoId, {
        mcp: ['server1', 'server2'],
        execute_code: true,
        web_search: false,
        file_search: true,
        memory: false,
        skills: false,
        artifacts: 'default',
      });
    });

    it('should fall back to spec values when timestamps have expired (>2 days)', () => {
      // Write values with expired timestamps (3 days old)
      const expiredTimestamp = (Date.now() - 3 * 24 * 60 * 60 * 1000).toString();
      const codeKey = `${LocalStorageKeys.LAST_CODE_TOGGLE_}${convoId}`;
      localStorage.setItem(codeKey, JSON.stringify(false));
      localStorage.setItem(`${codeKey}_TIMESTAMP`, expiredTimestamp);

      const modelSpec = createModelSpec({ executeCode: true });

      applyModelSpecEphemeralAgent({ convoId, modelSpec, updateEphemeralAgent });

      const agent = updateEphemeralAgent.mock.calls[0][1] as TEphemeralAgent;
      // Expired override should be ignored — spec value wins
      expect(agent.execute_code).toBe(true);
    });
  });

  // ─── Guard Clauses ─────────────────────────────────────────────────

  describe('guard clauses', () => {
    it('should not call updateEphemeralAgent when modelSpec is undefined', () => {
      applyModelSpecEphemeralAgent({
        convoId: 'convo-1',
        modelSpec: undefined,
        updateEphemeralAgent,
      });

      expect(updateEphemeralAgent).not.toHaveBeenCalled();
    });

    it('should not throw when updateEphemeralAgent is undefined', () => {
      expect(() =>
        applyModelSpecEphemeralAgent({
          convoId: 'convo-1',
          modelSpec: createModelSpec(),
          updateEphemeralAgent: undefined,
        }),
      ).not.toThrow();
    });

    it('should use NEW_CONVO key when convoId is empty string', () => {
      applyModelSpecEphemeralAgent({
        convoId: '',
        modelSpec: createModelSpec(),
        updateEphemeralAgent,
      });

      expect(updateEphemeralAgent).toHaveBeenCalledWith(Constants.NEW_CONVO, expect.any(Object));
    });
  });

  describe('skills badge reflects the spec (#15277)', () => {
    it.each([
      ['skills: true', true, true],
      ['a skill allowlist', ['research'], true],
      ['skills: false', false, false],
      ['no skills config', undefined, false],
    ])('seeds the badge from %s', (_label, specSkills, expected) => {
      const modelSpec = createModelSpec(
        specSkills === undefined ? {} : { skills: specSkills as TModelSpec['skills'] },
      );

      applyModelSpecEphemeralAgent({ convoId: null, modelSpec, updateEphemeralAgent });

      expect(updateEphemeralAgent).toHaveBeenCalledWith(
        Constants.NEW_CONVO,
        expect.objectContaining({ skills: expected }),
      );
    });

    it('layers a per-conversation skills opt-out over a spec that enables them', () => {
      const convoId = 'convo-abc';
      writeToolToggle(LocalStorageKeys.LAST_SKILLS_TOGGLE_, convoId, false);
      const modelSpec = createModelSpec({ skills: true });

      applyModelSpecEphemeralAgent({ convoId, modelSpec, updateEphemeralAgent });

      expect(updateEphemeralAgent).toHaveBeenCalledWith(
        convoId,
        expect.objectContaining({ skills: false }),
      );
    });
  });

  describe('spec safeguards restored after review (#15292)', () => {
    it('restores stored toggles a hidden spec does not configure', () => {
      const convoId = 'convo-hidden-partial';
      writeToolToggle(LocalStorageKeys.LAST_MEMORY_TOGGLE_, convoId, true);
      writeToolToggle(LocalStorageKeys.LAST_WEB_SEARCH_TOGGLE_, convoId, false);
      const modelSpec = createModelSpec({ hideBadgeRow: true, webSearch: true });
      delete (modelSpec as { memory?: unknown }).memory;

      applyModelSpecEphemeralAgent({ convoId, modelSpec, updateEphemeralAgent });

      /** The spec pins web search; it says nothing about memory, so erasing the
       *  stored value here would be a divergence the server cannot repair. */
      expect(updateEphemeralAgent).toHaveBeenCalledWith(
        convoId,
        expect.objectContaining({ web_search: true, memory: true }),
      );
    });

    it('ignores stored overrides for a spec that hides the badge row', () => {
      const convoId = 'convo-hidden';
      writeToolToggle(LocalStorageKeys.LAST_WEB_SEARCH_TOGGLE_, convoId, false);
      writeToolToggle(LocalStorageKeys.LAST_CODE_TOGGLE_, convoId, false);
      localStorage.setItem(`${LocalStorageKeys.LAST_MCP_}${convoId}`, JSON.stringify([]));
      const modelSpec = createModelSpec({ hideBadgeRow: true, webSearch: true });

      applyModelSpecEphemeralAgent({ convoId, modelSpec, updateEphemeralAgent });

      /** No badge exists to inspect or restore these, so a value stored under an
       *  earlier configuration must not silently disable a spec-enabled tool. */
      expect(updateEphemeralAgent).toHaveBeenCalledWith(
        convoId,
        expect.objectContaining({
          web_search: true,
          execute_code: true,
          mcp: ['spec-server1'],
        }),
      );
    });

    it('still layers stored overrides when the badge row is visible', () => {
      const convoId = 'convo-visible';
      writeToolToggle(LocalStorageKeys.LAST_WEB_SEARCH_TOGGLE_, convoId, false);
      const modelSpec = createModelSpec({ webSearch: true });

      applyModelSpecEphemeralAgent({ convoId, modelSpec, updateEphemeralAgent });

      expect(updateEphemeralAgent).toHaveBeenCalledWith(
        convoId,
        expect.objectContaining({ web_search: false }),
      );
    });

    it('does not let a stored skills toggle lift a spec hard opt-out', () => {
      const convoId = 'convo-skills-off';
      writeToolToggle(LocalStorageKeys.LAST_SKILLS_TOGGLE_, convoId, true);
      const modelSpec = createModelSpec({ skills: false });

      applyModelSpecEphemeralAgent({ convoId, modelSpec, updateEphemeralAgent });

      expect(updateEphemeralAgent).toHaveBeenCalledWith(
        convoId,
        expect.objectContaining({ skills: false }),
      );
    });

    it('honors a stored skills opt-out against a spec that enables them', () => {
      const convoId = 'convo-skills-user-off';
      writeToolToggle(LocalStorageKeys.LAST_SKILLS_TOGGLE_, convoId, false);
      const modelSpec = createModelSpec({ skills: true });

      applyModelSpecEphemeralAgent({ convoId, modelSpec, updateEphemeralAgent });

      expect(updateEphemeralAgent).toHaveBeenCalledWith(
        convoId,
        expect.objectContaining({ skills: false }),
      );
    });
  });
});
