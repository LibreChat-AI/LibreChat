import { createHash, randomBytes } from 'node:crypto';
import { getTenantId } from '@librechat/data-schemas';
import type {
  DiscordProofStorage,
  createDiscordConsentStorage,
  createDiscordApplicationStorage,
} from '@librechat/data-schemas';
import type { DiscordHttpConfig, createDiscordManagementSettingsReader } from './runtime';
import type { createDiscordConsentScope } from './browser';
import type { DiscordProviderClient } from './client';
import type { DiscordKeyring } from './keys';
import { discordCredentialScope } from './keys';
import { discordOAuthState } from './states';

export type DiscordProofError =
  | 'invalid_state'
  | 'identity_mismatch'
  | 'denied'
  | 'not_configured'
  | 'unavailable';
export type DiscordProofResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: DiscordProofError } };
export interface DiscordProofStart {
  url: string;
  flowId: string;
  nonce: string;
  verifier: string;
  lifetimeMs: number;
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const secret = () => randomBytes(32).toString('base64url');
const failure = (code: DiscordProofError) => ({ ok: false, error: { code } }) as const;

/**
 * Proves that the browser user who accepted a `/link` ticket is signed in to the Discord account
 * that ran the command. Discord's identify-only OAuth grant, bound to a PKCE verifier that only
 * the accepting browser holds, names the account; the consent activates only when it is the
 * ticket's own actor. The access token is used for that one lookup and then dropped.
 */
export function createDiscordLinkProof(deps: {
  consent: Pick<ReturnType<typeof createDiscordConsentStorage>, 'prove'>;
  proofs: DiscordProofStorage;
  applications: Pick<ReturnType<typeof createDiscordApplicationStorage>, 'credentials'>;
  keys: Pick<DiscordKeyring, 'open'>;
  provider: (
    config: DiscordHttpConfig,
  ) => Pick<DiscordProviderClient, 'identityURL' | 'exchangeIdentity'>;
  scope: ReturnType<typeof createDiscordConsentScope>;
  readSettings: ReturnType<typeof createDiscordManagementSettingsReader>;
  linkLifetimeMs: () => Promise<number>;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  return {
    async start(input: {
      userId: string;
      sessionId: string;
      applicationId: string;
      ticketHash: string;
      revision: string;
      expiresAtMs: number;
    }): Promise<DiscordProofResult<DiscordProofStart>> {
      const settings = await deps.readSettings();
      if (!settings.enabled) return failure('not_configured');
      const state = discordOAuthState('link');
      const verifier = secret();
      const nonce = secret();
      const url = deps.provider(settings).identityURL({
        applicationId: input.applicationId,
        state,
        challenge: createHash('sha256').update(verifier).digest('base64url'),
      });
      if (!url.ok) return failure('unavailable');
      const lifetimeMs = Math.min(settings.linking.proofLifetimeMs, input.expiresAtMs - now());
      if (lifetimeMs < 1) return failure('invalid_state');
      const stored = await deps.proofs.start({
        stateHash: digest(state),
        nonceHash: digest(nonce),
        userId: input.userId,
        sessionId: input.sessionId,
        applicationId: input.applicationId,
        ticketHash: input.ticketHash,
        revision: input.revision,
        expiresAt: new Date(now() + lifetimeMs),
      });
      if (!stored) return failure('invalid_state');
      return {
        ok: true,
        value: { url: url.value, flowId: digest(state), nonce, verifier, lifetimeMs },
      };
    },
    async finish(input: {
      userId: string;
      sessionId: string;
      state: string;
      nonce: string;
      verifier: string;
      code: string;
      issuer: string;
    }): Promise<DiscordProofResult<null>> {
      // A consumed state stays consumed on refusal, mismatch and network failure.
      const proof = await deps.proofs.consume({
        stateHash: digest(input.state),
        nonceHash: digest(input.nonce),
        userId: input.userId,
      });
      if (!proof || proof.sessionId !== input.sessionId) return failure('invalid_state');
      if (!input.code) return failure('denied');
      const settings = await deps.readSettings();
      if (!settings.enabled) return failure('not_configured');
      const application = await deps.applications.credentials(proof.applicationId);
      if (!application) return failure('unavailable');
      const identity = await deps.provider(settings).exchangeIdentity({
        applicationId: application.applicationId,
        clientSecret: await deps.keys.open(
          'cred',
          application.encryptedClientSecret,
          discordCredentialScope(
            getTenantId() || undefined,
            application.applicationId,
            application.generation,
          ),
        ),
        code: input.code,
        verifier: input.verifier,
        issuer: input.issuer,
      });
      if (!identity.ok)
        return failure(identity.error.code === 'invalid_grant' ? 'denied' : 'unavailable');
      const at = now();
      const proved = await deps.consent.prove(
        {
          ticketHash: proof.ticketHash,
          revision: proof.revision,
          userId: input.userId,
          actorId: identity.value.userId,
          expiresAt: new Date(at + (await deps.linkLifetimeMs())),
          leaseUntil: new Date(at + settings.requestTimeoutMs),
        },
        async (row) => (await deps.scope(row, input.userId))?.destination ?? null,
      );
      if (proved.ok) return { ok: true, value: null };
      if (proved.code === 'identity_mismatch') return failure('identity_mismatch');
      return failure(proved.code === 'invalid' ? 'invalid_state' : 'unavailable');
    },
  };
}
