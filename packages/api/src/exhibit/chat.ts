import { z } from 'zod';
import { tenantStorage } from '@librechat/data-schemas';
import {
  ResourceType,
  PermissionBits,
  Permissions,
  PermissionTypes,
  EXHIBITS_CONFIG_KEY,
} from 'librechat-data-provider';
import type {
  TArtifactExposure,
  TArtifactKind,
  TChatArtifacts,
  TArtifactError,
  TPublicArtifact,
  ArtifactVersionRef,
} from 'librechat-data-provider';
import type {
  AllMethods,
  AppConfig,
  LeanArtifact,
  ChooseSharedArtifacts,
} from '@librechat/data-schemas';
import type { Response } from 'express';
import type { CheckArtifactAccess, FilterArtifactAccess } from './access';
import type { CapabilityUser } from '~/middleware/capabilities';
import type { SharedLinkRules } from '~/shared-links/access';
import type { GetAppConfigOptions } from '~/app/service';
import type { ChatGrant, ViewLinks } from './origin';
import type { ViewerDeps } from './origin/viewer';
import type { ServerRequest } from '~/types/http';
import { arePublicLinksOn, createFindPublisher, publicLinkLimitsOf } from './public';
import { createViewerAccess, credentialsOf } from './origin/viewer';
import { canReadChat, readerOf } from '~/shared-links/access';
import { isSharedLinksEnabled } from '~/shared-links/config';
import { resolveStrictAppConfig } from '~/app/service';
import { getSafeErrorMetadata } from '~/utils/errors';
import { embedSettingsOf } from './embed/settings';

/** What someone who may read a shared chat sees of an artifact in it. */
export interface ChatArtifact {
  tenantId?: string;
  title: string;
  kind: TArtifactKind;
  version: number;
  live?: true;
  /** Whether whoever shared it may show artifacts inside others. */
  hasEmbeds: boolean;
}

/** Null for every reason there is, so that a reader does not learn which one it was. */
export type OpenChatArtifact = (
  asked: Pick<ChatGrant, 'shareId' | 'artifactId' | 'reader'> & {
    /** Left out for the newest one that was shared, which can be older than the live one. */
    version?: number;
  },
) => Promise<ChatArtifact | null>;

export interface ChatArtifactDeps {
  db: ViewerDeps['db'] &
    Pick<
      AllMethods,
      | 'getArtifactChats'
      | 'findPublicResourceIds'
      | 'findSharedResourceIds'
      | 'getArtifacts'
      | 'getSharedLink'
      | 'getArtifactVersion'
      | 'getShownArtifacts'
    >;
  check: CheckArtifactAccess;
  filter: FilterArtifactAccess;
  rules: SharedLinkRules;
  /** The check that sign-in uses. It knows the account only, not the network address. */
  isBanned: (userId: string) => Promise<boolean>;
  getAppConfig: (options: GetAppConfigOptions) => Promise<AppConfig | undefined>;
  env: NodeJS.ProcessEnv;
}

/**
 * Artifacts that were shared with a chat link. That gives no right on the artifact itself: it can
 * be opened for as long as the link works and whoever made it may share the artifact.
 */
export interface ChatArtifacts {
  /** For a link that is being made, or for the one with this id that is being updated. */
  choose: (sharer: CapabilityUser, linkId?: string) => ChooseSharedArtifacts;
  /** How many artifacts a person's chat shows, and how many of those they may share with it. */
  offer: (
    sharer: CapabilityUser,
    conversationId: string,
    targetMessageId?: string,
  ) => Promise<TChatArtifacts>;
  /**
   * Whether a reader can open artifacts of this person's shared chats at all. The settings of the
   * sharer decide, as in `open`: artifacts can be on for their role only. Runs in their tenant.
   */
  mayShow: (
    sharer: { id?: string; tenantId?: string },
    reader: { isSignedIn: boolean },
  ) => Promise<boolean>;
  waiting: (artifact: LeanArtifact, config: AppConfig) => Promise<TArtifactExposure['waiting']>;
  open: OpenChatArtifact;
}

const isOn = (config: AppConfig | undefined): boolean =>
  config?.[EXHIBITS_CONFIG_KEY]?.enabled === true;

export function createChatArtifacts({
  db,
  env,
  check,
  rules,
  filter,
  isBanned,
  getAppConfig,
}: ChatArtifactDeps): ChatArtifacts {
  const viewers = createViewerAccess({ db, check, isBanned, getAppConfig });
  const findPublisher = createFindPublisher({ db, isBanned });

  /**
   * Without a tenant, a query runs unfiltered, as it does everywhere in an installation without
   * tenants. In strict mode it must not run at all, and what it was for is then refused.
   */
  const canLookUp = (tenantId: string | undefined): boolean =>
    Boolean(tenantId) || env.TENANT_ISOLATION_STRICT !== 'true';

  /** The role needs what it takes to share the artifact itself with the same people. */
  async function mayShare({ role }: CapabilityUser, isPublic: boolean): Promise<boolean> {
    const granted = (await db.getRoleByName(role))?.permissions?.[PermissionTypes.ARTIFACTS];
    const needed = isPublic ? Permissions.SHARE_PUBLIC : Permissions.SHARE;
    return granted?.[Permissions.USE] === true && granted[needed] === true;
  }

  /** The ones of these artifacts that this person may share. */
  async function findShareable(
    sharer: CapabilityUser,
    target: string[] | LeanArtifact,
  ): Promise<LeanArtifact[]> {
    const restoring = !Array.isArray(target);
    const artifacts = restoring
      ? [target]
      : (await db.getArtifacts(target)).filter(({ archivedAt }) => !archivedAt);
    const idOf = ({ _id }: LeanArtifact): string => _id.toString();
    const allowed = await filter(sharer, artifacts.map(idOf), 'share', restoring);
    return artifacts.filter((artifact) => allowed.has(idOf(artifact)));
  }

  /** Whether a link is for everyone. A new one is, if the role allows that. */
  async function isPublic({ role }: CapabilityUser, linkId?: string): Promise<boolean> {
    if (linkId) {
      return rules.isPublic(linkId);
    }
    const granted = (await db.getRoleByName(role))?.permissions?.[PermissionTypes.SHARED_LINKS];
    return granted?.[Permissions.SHARE_PUBLIC] === true;
  }

  const choose =
    (sharer: CapabilityUser, linkId?: string): ChooseSharedArtifacts =>
    async (shown) => {
      if (shown.length === 0) {
        return [];
      }
      const [config, roleAllows] = await Promise.all([
        resolveStrictAppConfig(getAppConfig, sharer),
        isPublic(sharer, linkId).then((everyone) => mayShare(sharer, everyone)),
      ]);
      if (!isOn(config) || !roleAllows) {
        return [];
      }
      const ids = Array.from(new Set(shown.map(({ artifactId }) => artifactId)));
      const found = await findShareable(sharer, ids);
      const allowed = new Set(found.map(({ artifactId }) => artifactId));
      return shown.filter(({ artifactId }) => allowed.has(artifactId));
    };

  const isOpenTo = (config: AppConfig | undefined, isSignedIn: boolean): boolean =>
    isOn(config) && (isSignedIn || arePublicLinksOn(config, env));

  async function mayShow(
    { id, tenantId }: { id?: string; tenantId?: string },
    { isSignedIn }: { isSignedIn: boolean },
  ): Promise<boolean> {
    const sharer =
      id === undefined || !canLookUp(tenantId) ? null : await findPublisher(id, tenantId);
    return (
      sharer !== null && isOpenTo(await resolveStrictAppConfig(getAppConfig, sharer), isSignedIn)
    );
  }

  const count = (refs: ArtifactVersionRef[]): number =>
    new Set(refs.map(({ artifactId }) => artifactId)).size;

  async function offer(
    sharer: CapabilityUser,
    conversationId: string,
    targetMessageId?: string,
  ): Promise<TChatArtifacts> {
    const [shown, link] = await Promise.all([
      db.getShownArtifacts(sharer.id, conversationId, targetMessageId),
      db.getSharedLink(sharer.id, conversationId),
    ]);
    return { shown: count(shown), allowed: count(await choose(sharer, link._id)(shown)) };
  }

  interface Audience {
    sharerId: string;
    tenantId?: string;
    isPublic: boolean;
    isSignedIn: boolean;
  }

  /** Only a restore check supplies the already loaded, archived artifact. */
  async function publication(
    { sharerId, tenantId, isPublic, isSignedIn }: Audience,
    target: string[] | LeanArtifact,
  ) {
    const sharer = await findPublisher(sharerId, tenantId);
    if (!sharer) {
      return null;
    }
    const [config, roleAllows, [artifact]] = await Promise.all([
      resolveStrictAppConfig(getAppConfig, sharer),
      mayShare(sharer, isPublic),
      findShareable(sharer, target),
    ]);
    return isOpenTo(config, isSignedIn) && roleAllows && artifact ? { config, artifact } : null;
  }

  /** Runs in the tenant of the chat, also without one: that of the reader decides nothing here. */
  async function resolve(
    { artifactId, version }: ArtifactVersionRef,
    reader: Audience,
  ): Promise<ChatArtifact | null> {
    const shared = await publication(reader, [artifactId]);
    if (!shared) {
      return null;
    }
    const { config, artifact } = shared;
    const { tenantId } = reader;
    const exists = await db.getArtifactVersion(artifact, version);
    return (
      exists && {
        tenantId,
        title: artifact.title,
        kind: artifact.kind,
        version,
        hasEmbeds: embedSettingsOf(config).enabled,
        ...(exists.live && { live: true }),
      }
    );
  }

  /** A signed-in reader can open every public chat a guest can, plus restricted chats. */
  async function waiting(
    artifact: LeanArtifact,
    config: AppConfig,
  ): Promise<TArtifactExposure['waiting']> {
    if (!isSharedLinksEnabled(env) || !canLookUp(artifact.tenantId)) {
      return 'no';
    }
    const rows = await db.getArtifactChats(artifact, publicLinkLimitsOf(config).maxRestoreChats);
    if (!rows) {
      return 'maybe';
    }
    if (!rows.length) {
      return 'no';
    }
    const ids = await db.findPublicResourceIds(
      ResourceType.SHARED_LINK,
      PermissionBits.VIEW,
      rows.map((row) => row._id),
      true,
    );
    const visible = new Set(ids.map(String));
    const groups = new Map<string, { sharerId: string; isPublic: boolean; ids: string[] }>();
    for (const { _id, user } of rows) {
      const id = _id.toString();
      const everyone = visible.has(id);
      const key = `${user}:${everyone}`;
      const group = groups.get(key);
      if (group) {
        group.ids.push(id);
      } else {
        groups.set(key, { sharerId: user, isPublic: everyone, ids: [id] });
      }
    }
    const answers = await Promise.all(
      [...groups.values()].map(async ({ sharerId, isPublic, ids }) => {
        const allowed = await canReadChat(isPublic, true, async (permission) => {
          const shared = await db.findSharedResourceIds(
            ResourceType.SHARED_LINK,
            ids,
            sharerId,
            permission,
            true,
          );
          return shared.length > 0;
        });
        if (!allowed) {
          return false;
        }
        return publication(
          { sharerId, tenantId: artifact.tenantId, isPublic, isSignedIn: true },
          artifact,
        );
      }),
    );
    return answers.some(Boolean) ? 'yes' : 'no';
  }

  return {
    waiting(artifact, config) {
      const { tenantId } = artifact;
      const check = () => waiting(artifact, config);
      return tenantId
        ? tenantStorage.run({ ...tenantStorage.getStore(), tenantId }, check)
        : check();
    },
    offer,
    choose,
    mayShow,

    async open({ shareId, artifactId, version: asked, reader }) {
      if (!isSharedLinksEnabled(env) || (reader && !canLookUp(reader.tenantId))) {
        return null;
      }
      const viewer =
        reader &&
        (await tenantStorage.run({ tenantId: reader.tenantId }, async () => viewers.load(reader)));
      if (viewer === null) {
        return null;
      }
      const access = await rules.open(shareId, viewer && readerOf(viewer));
      if (!access.ok) {
        return null;
      }
      const { artifacts, tenantId, user: sharerId } = access.share;
      const versions = (artifacts ?? []).flatMap((one) =>
        one.artifactId === artifactId && one.version === (asked ?? one.version)
          ? [one.version]
          : [],
      );
      if (versions.length === 0 || !sharerId || !canLookUp(tenantId)) {
        return null;
      }
      const version = Math.max(...versions);
      return tenantStorage.run({ tenantId }, async () =>
        resolve(
          { artifactId, version },
          { sharerId, tenantId, isPublic: access.isPublic, isSignedIn: viewer !== undefined },
        ),
      );
    },
  };
}

const viewSchema = z.object({
  shareId: z.string().min(1).max(64),
  artifactId: z.string().min(1).max(64),
  version: z.coerce.number().int().min(1),
});
const chosenSchema = z.object({ includeArtifacts: z.literal(true) });
const chatSchema = z.object({ conversationId: z.string().min(1) });
const tailSchema = z.object({ targetMessageId: z.string().min(1).optional() });

type ChatRequest = ServerRequest & { params: Record<string, string | undefined> };

export interface ChatArtifactHandlers {
  /** Where a reader of a shared chat loads an artifact of it from. Asks for no sign-in. */
  view: (req: ChatRequest, res: Response) => Promise<void>;
  /** For the owner of a chat, before they share it. */
  offer: (req: ChatRequest, res: Response) => Promise<void>;
  /** What the person asked to share along with a link they make, or update if it has an id. */
  chosen: (req: ChatRequest, linkId?: string) => ChooseSharedArtifacts | undefined;
}

/** What the rights of a signed-in request are read from. */
export function sharerOf({ user }: Pick<ServerRequest, 'user'>): CapabilityUser {
  if (!user) {
    throw new Error('[exhibit] Request has no user');
  }
  const { id, role, tenantId, idOnTheSource } = user;
  return { id, role: role ?? '', tenantId, idOnTheSource: idOnTheSource ?? null };
}

const NOT_FOUND: TArtifactError = { error: { code: 'not_found' } };

export function createChatArtifactHandlers({
  chats,
  views,
  logger,
}: {
  chats: Pick<ChatArtifacts, 'open' | 'offer' | 'choose'>;
  views: ViewLinks;
  logger: { error: (...args: unknown[]) => void };
}): ChatArtifactHandlers {
  const handle =
    (name: string, run: ChatArtifactHandlers['view']): ChatArtifactHandlers['view'] =>
    async (req, res) => {
      res.set('Cache-Control', 'private, no-store');
      try {
        await run(req, res);
      } catch (error) {
        logger.error(`[exhibit] ${name} failed`, getSafeErrorMetadata(error));
        res.status(500).json({ error: { code: 'server_error' } } satisfies TArtifactError);
      }
    };

  return {
    /** Only this one word shares an artifact. Anything else leaves them locked. */
    chosen: (req, linkId) =>
      chosenSchema.safeParse(req.body).success ? chats.choose(sharerOf(req), linkId) : undefined,

    view: handle('opening an artifact of a shared chat', async (req, res) => {
      const asked = viewSchema.safeParse(req.params);
      if (!asked.success) {
        res.status(404).json(NOT_FOUND);
        return;
      }
      const { user, config } = req;
      const grant = {
        ...asked.data,
        ...(user && {
          reader: {
            userId: user.id,
            credentials: credentialsOf(user),
            ...(user.tenantId && { tenantId: user.tenantId }),
          },
        }),
      };
      const found = await chats.open(grant);
      const signed =
        found &&
        views({ ...grant, tenantId: found.tenantId, ...(found.live && { live: true }) }, config);
      if (!found || !signed) {
        res.status(404).json(NOT_FOUND);
        return;
      }
      const shown: TPublicArtifact = {
        title: found.title,
        kind: found.kind,
        url: signed.url,
        expiresAt: signed.expiresAt.toISOString(),
      };
      res.status(200).json(shown);
    }),

    offer: handle('counting the artifacts of a chat', async (req, res) => {
      const chat = chatSchema.safeParse(req.params);
      const tail = tailSchema.safeParse(req.query);
      if (!chat.success || !tail.success) {
        res.status(400).json({ error: { code: 'invalid_request' } } satisfies TArtifactError);
        return;
      }
      const { conversationId } = chat.data;
      const { targetMessageId } = tail.data;
      res.status(200).json(await chats.offer(sharerOf(req), conversationId, targetMessageId));
    }),
  };
}
