import type { Sealer } from '~/crypto/sealer';
import type { FlowSeal } from '~/flow/types';
import { createFlowSeal } from '~/flow/seal';

/** What says how far a sign-in is and which one it was. The tokens themselves are sealed. */
const OPEN_RESULT: ReadonlySet<string> = new Set([
  'expires_at',
  'obtained_at',
  'authorization_id',
  'credential_set_id',
  'publication_generation',
]);
const SECRET_METADATA: ReadonlySet<string> = new Set([
  'clientInfo',
  'codeVerifier',
  'oauthHeaders',
]);

const result = (field: string) => !OPEN_RESULT.has(field);

/** The flows of MCP sign-ins, whose store other processes read as well. */
export const createMCPFlowSeal = (sealer?: Sealer): FlowSeal =>
  createFlowSeal(
    {
      mcp_oauth: { result, metadata: (field) => SECRET_METADATA.has(field) },
      mcp_get_tokens: { result },
    },
    sealer,
  );
