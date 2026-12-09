import { tenantStorage, SYSTEM_TENANT_ID } from '@librechat/data-schemas';
import type { Agent } from 'librechat-data-provider';
import {
  beginPrimaryAgentAccess,
  takeAuthorizedPrimaryAgent,
  takeBoundedPrimaryAgent,
} from './authorized';

const agent = {
  id: 'agent_A',
  tenantId: 'tenant-a',
  name: null,
  description: null,
  created_at: 0,
  avatar: null,
  provider: 'openAI',
  model: 'fixture',
  model_parameters: {
    temperature: 1,
    maxContextTokens: 4096,
    max_context_tokens: 4096,
    max_output_tokens: 1024,
    top_p: 1,
    frequency_penalty: 0,
    presence_penalty: 0,
  },
  version: 3,
} satisfies Agent & { tenantId: string };
const request = () => ({ user: { id: 'user-a', role: 'USER', tenantId: 'tenant-a' } });
const scoped = (fn: () => void) => tenantStorage.run({ tenantId: 'tenant-a' }, fn);

describe('primary agent authorization handoff', () => {
  it('hands off only to the original request, once', () => {
    scoped(() => {
      const req = request();
      beginPrimaryAgentAccess(req)(agent.id, agent);
      expect(takeAuthorizedPrimaryAgent({ ...req }, agent.id)).toBeUndefined();
      expect(takeAuthorizedPrimaryAgent(req, agent.id)).toBe(agent);
      expect(takeAuthorizedPrimaryAgent(req, agent.id)).toBeUndefined();
    });
  });

  it('passes the loaded proof to the bounded sender exactly once', () => {
    scoped(() => {
      const req = request();
      beginPrimaryAgentAccess(req)(agent.id, agent);
      expect(takeAuthorizedPrimaryAgent(req, agent.id, true)).toBe(agent);
      expect(takeBoundedPrimaryAgent({ ...req }, agent.id)).toBeUndefined();
      expect(takeBoundedPrimaryAgent(req, agent.id)).toBe(agent);
      expect(takeBoundedPrimaryAgent(req, agent.id)).toBeUndefined();
    });
  });

  it('invalidates a loaded proof when authority changes', () => {
    scoped(() => {
      const req = request();
      beginPrimaryAgentAccess(req)(agent.id, agent);
      expect(takeAuthorizedPrimaryAgent(req, agent.id, true)).toBe(agent);
      req.user.role = 'changed';
      expect(takeBoundedPrimaryAgent(req, agent.id)).toBeUndefined();
      req.user.role = 'USER';
      expect(takeBoundedPrimaryAgent(req, agent.id)).toBeUndefined();
    });
  });

  it.each(['id', 'role', 'tenantId'] as const)('does not reuse after user %s changes', (key) => {
    scoped(() => {
      const req = request();
      beginPrimaryAgentAccess(req)(agent.id, agent);
      req.user[key] += '-changed';
      expect(takeAuthorizedPrimaryAgent(req, agent.id)).toBeUndefined();
    });
  });

  it('requires the same request and ambient tenant and a matching document tenant', () => {
    scoped(() => {
      const req = { ...request(), tenantId: 'tenant-a' };
      beginPrimaryAgentAccess(req)(agent.id, { ...agent, tenantId: 'tenant-b' });
      expect(takeAuthorizedPrimaryAgent(req, agent.id)).toBeUndefined();
      beginPrimaryAgentAccess(req)(agent.id, agent);
      req.tenantId = 'tenant-b';
      expect(takeAuthorizedPrimaryAgent(req, agent.id)).toBeUndefined();
      req.tenantId = 'tenant-a';
      beginPrimaryAgentAccess(req)(agent.id, agent);
      tenantStorage.run({ tenantId: 'tenant-b' }, () => {
        expect(takeAuthorizedPrimaryAgent(req, agent.id)).toBeUndefined();
      });
    });
  });

  it('discards the handoff when the effective ID changes', () => {
    scoped(() => {
      const req = request();
      beginPrimaryAgentAccess(req)(agent.id, agent);
      expect(takeAuthorizedPrimaryAgent(req, 'agent_B')).toBeUndefined();
      expect(takeAuthorizedPrimaryAgent(req, agent.id)).toBeUndefined();
    });
  });

  it('does not reuse across replay or a fresh check without an ACL result', () => {
    scoped(() => {
      const req = { ...request(), resumeReplayed: false };
      beginPrimaryAgentAccess(req)(agent.id, agent);
      beginPrimaryAgentAccess(req)(agent.id); // A bypass did not resolve the agent.
      expect(takeAuthorizedPrimaryAgent(req, agent.id)).toBeUndefined();
      beginPrimaryAgentAccess(req)(agent.id, agent);
      req.resumeReplayed = true;
      expect(takeAuthorizedPrimaryAgent(req, agent.id)).toBeUndefined();
      beginPrimaryAgentAccess(req)(agent.id, agent);
      req.resumeReplayed = false;
      expect(takeAuthorizedPrimaryAgent(req, agent.id)).toBeUndefined();
    });
  });

  it('does not reuse system-scoped reads', () => {
    tenantStorage.run({ tenantId: SYSTEM_TENANT_ID }, () => {
      const req = { user: { id: 'user-a' }, tenantId: SYSTEM_TENANT_ID };
      beginPrimaryAgentAccess(req)(agent.id, { ...agent, tenantId: SYSTEM_TENANT_ID });
      expect(takeAuthorizedPrimaryAgent(req, agent.id)).toBeUndefined();
    });
  });
});
