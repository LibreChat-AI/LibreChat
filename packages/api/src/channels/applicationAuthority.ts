import { channelConfigSchema } from 'librechat-data-provider';
import type { AgentChannelMethods, ChannelRunStorage } from '@librechat/data-schemas';
import type { ChannelAuthority, ChannelAuthorityDependencies } from './authority';
import type { ChannelResponseCredentialDependencies } from './credentials';
import type { UserTextKeyOptions } from '~/protection/private/keys';
import type { ChannelApplicationPolicy } from './applicationPolicy';
import type { ChannelText } from './privateText';
import { createChannelResponseCredentials } from './credentials';
import { checkRemoteAgentAccess } from '~/apiKeys/service';
import { createChannelAuthority } from './authority';
import { updateSlackLinkReply } from './linkReply';
import { createChannelText } from './privateText';

export interface ChannelApplicationAuthorityDependencies
  extends Omit<
    ChannelAuthorityDependencies,
    | 'channels'
    | 'getConfig'
    | 'getLifetimes'
    | 'getAgentPermissions'
    | 'publicBaseUrl'
    | 'requireSlackLinkEmailMatch'
  > {
  channels: Pick<AgentChannelMethods, 'getAgentChannelMetadata' | 'getActiveAgentChannel'>;
  storage: ChannelRunStorage;
  policy: ChannelApplicationPolicy;
  /** The keys that markers in stored text are made with. */
  textKeys: UserTextKeyOptions;
  publicBaseUrl?: string;
  onLinkReplyError?: () => void;
  access: Pick<
    Parameters<typeof checkRemoteAgentAccess>[0],
    'getAgent' | 'getEffectivePermissions'
  >;
  credentials: Omit<
    ChannelResponseCredentialDependencies,
    'storage' | 'getChannel' | 'resolvePrincipal' | 'lifetimeMs'
  >;
}
export interface ChannelApplicationAuthority {
  /** Takes no message of a run but the way `text` lets it be kept. */
  storage: ChannelRunStorage;
  text: ChannelText;
  policy: ChannelApplicationPolicy;
  authority: ChannelAuthority;
  responseCredentials: ReturnType<typeof createChannelResponseCredentials>;
  authorizeChannelResponseKeyRequest: ReturnType<
    typeof createChannelResponseCredentials
  >['authorizeRequest'];
  authorizeChannelResponseKeySource: ReturnType<
    typeof createChannelResponseCredentials
  >['authorizeSource'];
}

/** Both key validation and live participant authorization share the canonical authority instance. */
export function createChannelApplicationAuthority(
  deps: ChannelApplicationAuthorityDependencies,
): ChannelApplicationAuthority {
  const defaultSlackTimeoutMs = channelConfigSchema.shape.slackApp
    .unwrap()
    .parse({}).requestTimeoutMs;
  const text = createChannelText({ ...deps.textKeys, readPolicy: deps.policy.textPolicy });
  const storage = text.protect(deps.storage);
  const authority = createChannelAuthority({
    channels: deps.channels,
    identityStorage: deps.identityStorage,
    runStorage: storage,
    requireSignIn: deps.requireSignIn,
    homeStorage: deps.homeStorage,
    reply: deps.reply ?? {
      encrypt: deps.credentials.encrypt,
      decrypt: deps.credentials.decrypt,
      update: async (url, view) =>
        updateSlackLinkReply(
          url,
          view,
          (await deps.policy.config()).slackApp?.requestTimeoutMs ?? defaultSlackTimeoutMs,
        ),
      onError: deps.onLinkReplyError ?? (() => {}),
    },
    readSlackProfile: deps.readSlackProfile,
    requireSlackLinkEmailMatch: async () => (await deps.policy.config()).requireSlackLinkEmailMatch,
    findUser: deps.findUser,
    getRole: deps.getRole,
    isPrincipalActive: deps.isPrincipalActive,
    enrollmentRequired: deps.enrollmentRequired,
    publicBaseUrl: deps.publicBaseUrl,
    getConfig: deps.policy.config,
    getLifetimes: deps.policy.config,
    getAgentPermissions: async (agentId, user) =>
      (await checkRemoteAgentAccess({ ...deps.access, agentId, userId: user.id, role: user.role }))
        .permissions,
  });
  const responseCredentials = createChannelResponseCredentials({
    ...deps.credentials,
    storage,
    getChannel: deps.channels.getAgentChannelMetadata,
    resolvePrincipal: authority.resolvePrincipal,
    lifetimeMs: async () => (await deps.policy.config()).responseCredentialLifetimeMs,
  });
  return {
    storage,
    text,
    policy: deps.policy,
    authority,
    responseCredentials,
    authorizeChannelResponseKeyRequest: responseCredentials.authorizeRequest,
    authorizeChannelResponseKeySource: responseCredentials.authorizeSource,
  };
}
