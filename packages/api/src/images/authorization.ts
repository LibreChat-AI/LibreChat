import { createHash } from 'node:crypto';
import jwt, { type JwtPayload } from 'jsonwebtoken';
import { ResourceType, PrincipalType, PermissionBits } from 'librechat-data-provider';
import {
  logger,
  runAsSystem,
  escapeRegExp,
  tenantStorage,
  matchStoredURL,
  ResourceCapabilityMap,
} from '@librechat/data-schemas';
import type { IAgent, IUser, StoredBlobFile, SystemCapability } from '@librechat/data-schemas';
import type { IRouter, Request, Response, NextFunction, RequestHandler } from 'express';
import type { QueryFilter, ProjectionType, Types } from 'mongoose';
import type { TokenIssuance, TwoFactorAccount, TwoFactorTokenCredential } from '~/auth/twoFactor';
import type { AzureImage, AzureImageAccess } from '~/cdn/azure-images';
import type { FileViewer, ReadableFile } from '~/files/access';
import {
  isTokenRetired,
  isTwoFactorEnrollmentRequired,
  TOKEN_RETIREMENT_FIELDS,
} from '~/auth/twoFactor';
import { AUTH_USER_DELETION_FENCE_FIELD, isAuthUserDeletionFenced } from '~/auth/userDocCache';
import { getAuthorizingCredential, isAnonymousViewer } from '~/auth/gates';

const MAX_URL_LENGTH = 2048;
const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;
const AGENT_AVATAR_PATTERN = /^agent-(.+)-avatar-\d+\.[^/]+$/;
const IMAGE_USER_PROJECTION = `role tenantId idOnTheSource avatar provider twoFactorEnabled ${TOKEN_RETIREMENT_FIELDS} ${AUTH_USER_DELETION_FENCE_FIELD}`;

type Principal = {
  principalType: PrincipalType;
  principalId?: string | Types.ObjectId;
};

type ImageUser = Pick<
  TwoFactorAccount,
  'provider' | 'twoFactorEnabled' | 'twoFactorEnrolledAt' | 'credentialsChangedAt'
> &
  Pick<IUser, 'agentTriggerDeletionStartedAt'> & {
    role?: string | null;
    tenantId?: string;
    idOnTheSource?: string | null;
    avatar?: string | null;
  };

type ImagePath = {
  ownerId: string;
  filename: string;
  canonicalPath: string;
  agentId?: string;
};

type ImageAuthResult =
  | { status: 'missing' }
  | { status: 'invalid' }
  | ({ status: 'authenticated' } & TwoFactorTokenCredential);

type OpenIdCookieAuthResult =
  | { status: 'invalid' }
  | ({ status: 'legacy'; userId: string } & TokenIssuance)
  | ({ status: 'authenticated'; userId: string } & TokenIssuance);

export interface ImageAuthorizationDeps {
  isTrashedImagePath?: (ownerId: string, paths: string[]) => Promise<boolean>;
  /** The private Azure blobs an image path can name; empty for every other storage. */
  getAzureImages?: (ownerId: string, filename: string) => Promise<AzureImage[]>;
  /** The owner's file records stored at one of these blob URLs. */
  getAzureFiles?: (ownerId: string, urls: string[]) => Promise<StoredBlobFile[]>;
  /** The rule file downloads apply, so an image is no easier to read than its file. */
  canReadFile?: (viewer: FileViewer, file: ReadableFile) => Promise<boolean>;
  parseCookies: (cookieHeader: string) => Record<string, string | undefined>;
  isOpenIdReuseEnabled: () => boolean;
  isBanned: (id: string) => Promise<boolean>;
  getBasePath: () => string;
  findSession: (query: { userId: string; refreshToken: string }) => Promise<unknown | null>;
  getUserById: (userId: string, select: string) => Promise<ImageUser | null>;
  getAgent: (
    query: QueryFilter<IAgent>,
    projection?: ProjectionType<IAgent>,
  ) => Promise<Pick<IAgent, '_id' | 'avatar'> | null>;
  getImageConfig?: (params: { userId: string; user: ImageUser }) => Promise<{
    secureImageLinks?: boolean;
  }>;
  getUserPrincipals: (params: {
    userId: string;
    role?: string | null;
    idOnTheSource?: string | null;
  }) => Promise<Principal[]>;
  hasCapabilityForPrincipals: (params: {
    principals: Principal[];
    capability: SystemCapability;
    tenantId?: string;
  }) => Promise<boolean>;
  hasPermission: (
    principals: Principal[],
    resourceType: ResourceType,
    resourceId: string | Types.ObjectId,
    permissionBit: number,
  ) => Promise<boolean>;
}

export interface ImageAuthorizationOptions {
  secureImageLinks?: boolean;
}

type ImageRequest = Request & {
  user?: { id?: string; tenantId?: string };
  authStrategy?: string;
  session?: Request['session'] & {
    openidTokens?: { refreshToken?: string };
  };
};

function parseImagePath(originalUrl: string, basePath: string): ImagePath | null {
  const rawPath = originalUrl.split(/[?#]/, 1)[0];
  if (!rawPath || rawPath.length > MAX_URL_LENGTH) {
    return null;
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return null;
  }

  if (decodedPath.includes('\0')) {
    return null;
  }

  let decodedBasePath: string;
  try {
    decodedBasePath = decodeURIComponent(basePath);
  } catch {
    return null;
  }
  const imagesPath = `${decodedBasePath}/images`;
  const imagesPrefix = `${imagesPath}/`;
  const normalizedPath = decodedPath.startsWith(imagesPrefix)
    ? `${imagesPrefix}${decodedPath.slice(imagesPrefix.length).replace(/^\/+/, '')}`
    : decodedPath;
  const match = normalizedPath.match(
    new RegExp(`^${escapeRegExp(imagesPath)}/([a-f0-9]{24})/([^/]+)$`, 'i'),
  );
  if (!match) {
    return null;
  }

  const [, ownerId, filename] = match;
  if (filename === '.' || filename === '..' || filename.includes('\\')) {
    return null;
  }
  return {
    ownerId,
    filename,
    canonicalPath: `/images/${ownerId}/${encodeURIComponent(filename)}`,
    agentId: filename.match(AGENT_AVATAR_PATTERN)?.[1],
  };
}

function getSignedCredential(token: string | undefined): TwoFactorTokenCredential | null {
  const secret = process.env.JWT_REFRESH_SECRET;
  if (!token || !secret) {
    return null;
  }
  try {
    const payload = jwt.verify(token, secret) as JwtPayload;
    return typeof payload.id === 'string' && OBJECT_ID_PATTERN.test(payload.id)
      ? { userId: payload.id, issuedAt: payload.iat, issuedAtMs: payload.issuedAtMs }
      : null;
  } catch (error) {
    logger.warn('[imageAuthorization] Invalid signed user token', error);
    return null;
  }
}

function getSignedOpenIdUserId(
  token: string | undefined,
  refreshToken: string,
): OpenIdCookieAuthResult {
  const secret = process.env.JWT_REFRESH_SECRET;
  if (!token || !secret) {
    return { status: 'invalid' };
  }
  try {
    const payload = jwt.verify(token, secret) as JwtPayload;
    if (typeof payload.id !== 'string' || !OBJECT_ID_PATTERN.test(payload.id)) {
      return { status: 'invalid' };
    }
    if (typeof payload.refreshTokenHash !== 'string') {
      return {
        status: 'legacy',
        userId: payload.id,
        issuedAt: payload.iat,
        issuedAtMs: payload.issuedAtMs,
      };
    }
    const refreshTokenHash = createHash('sha256').update(refreshToken).digest('base64url');
    return payload.refreshTokenHash === refreshTokenHash
      ? {
          status: 'authenticated',
          userId: payload.id,
          issuedAt: payload.iat,
          issuedAtMs: payload.issuedAtMs,
        }
      : { status: 'invalid' };
  } catch (error) {
    logger.warn('[imageAuthorization] Invalid signed OpenID user token', error);
    return { status: 'invalid' };
  }
}

function getStoredPathCandidates(imagePath: ImagePath): string[] {
  const { canonicalPath, ownerId, filename } = imagePath;
  const candidates = [
    canonicalPath,
    `${canonicalPath}?manual=false`,
    `${canonicalPath}?manual=true`,
  ];
  const storedPath = `/images/${ownerId}/${filename}`;
  // Legacy raw filenames are aliases only when URL parsing cannot change their identity.
  if (storedPath !== canonicalPath && !/[?#%]/.test(filename)) {
    candidates.push(storedPath, `${storedPath}?manual=false`, `${storedPath}?manual=true`);
  }
  return candidates;
}

async function authenticateRequest(
  req: ImageRequest,
  deps: ImageAuthorizationDeps,
): Promise<ImageAuthResult> {
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader || isAnonymousViewer(req)) {
    return { status: 'missing' };
  }

  let parsed: Record<string, string | undefined>;
  try {
    parsed = deps.parseCookies(cookieHeader);
  } catch {
    return { status: 'invalid' };
  }

  const refreshToken = parsed.refreshToken;
  if (!refreshToken) {
    return { status: 'missing' };
  }

  if (parsed.token_provider === 'openid' && deps.isOpenIdReuseEnabled()) {
    const openIdAuth = getSignedOpenIdUserId(parsed.openid_user_id, refreshToken);
    if (openIdAuth.status === 'invalid') {
      return { status: 'invalid' };
    }
    if (openIdAuth.status === 'legacy') {
      return refreshToken === req.session?.openidTokens?.refreshToken
        ? { ...openIdAuth, status: 'authenticated' }
        : { status: 'invalid' };
    }
    const session = await runAsSystem(() =>
      deps.findSession({ userId: openIdAuth.userId, refreshToken }),
    );
    return session ? openIdAuth : { status: 'invalid' };
  }

  const credential = getSignedCredential(refreshToken);
  if (!credential) {
    return { status: 'invalid' };
  }
  const session = await runAsSystem(() =>
    deps.findSession({ userId: credential.userId, refreshToken }),
  );
  return session ? { status: 'authenticated', ...credential } : { status: 'invalid' };
}

async function loadPrincipals(
  userId: string,
  user: ImageUser,
  deps: ImageAuthorizationDeps,
): Promise<Principal[]> {
  return deps.getUserPrincipals({
    userId,
    role: user.role,
    idOnTheSource: user.idOnTheSource ?? null,
  });
}

const findStoredBlob = (images: AzureImage[], stored?: string | null): string | undefined =>
  images.find((image) => stored != null && matchStoredURL(image.url).test(stored))?.blob;

/** Runs a read as the viewer, so it sees the records any other request of theirs would. */
const runAsViewer = <T>(viewerId: string, viewer: ImageUser, read: () => Promise<T>): Promise<T> =>
  viewer.tenantId
    ? tenantStorage.run({ tenantId: viewer.tenantId, userId: viewerId }, read)
    : runAsSystem(read);

/** The blob a file record of the path's owner names, when the viewer may read that file. */
async function findReadableBlob(
  images: AzureImage[],
  ownerId: string,
  viewerId: string,
  viewer: ImageUser,
  deps: ImageAuthorizationDeps,
): Promise<string | undefined> {
  const { getAzureFiles, canReadFile } = deps;
  if (!getAzureFiles || !canReadFile) {
    return undefined;
  }
  return runAsViewer(viewerId, viewer, async () => {
    const files = await getAzureFiles(
      ownerId,
      images.map(({ url }) => url),
    );
    const reader = { id: viewerId, role: viewer.role ?? undefined, tenantId: viewer.tenantId };
    for (const file of files) {
      if (await canReadFile(reader, file)) {
        return findStoredBlob(images, file.filepath);
      }
    }
    return undefined;
  });
}

function findAvatarAgent(
  imagePath: ImagePath,
  paths: string[],
  images: AzureImage[],
  deps: ImageAuthorizationDeps,
): Promise<Pick<IAgent, '_id' | 'avatar'> | null> {
  return deps.getAgent(
    {
      id: imagePath.agentId,
      'avatar.filepath': { $in: [...paths, ...images.map(({ url }) => matchStoredURL(url))] },
    },
    { _id: 1, 'avatar.filepath': 1 },
  );
}

async function canViewAgentAvatar(
  agent: Pick<IAgent, '_id'>,
  viewerId: string | undefined,
  viewer: ImageUser | null,
  owner: ImageUser,
  deps: ImageAuthorizationDeps,
): Promise<boolean> {
  const publicPrincipal: Principal[] = [{ principalType: PrincipalType.PUBLIC }];
  if (!viewerId) {
    return deps.hasPermission(publicPrincipal, ResourceType.AGENT, agent._id, PermissionBits.VIEW);
  }

  if (!viewer || viewer.tenantId !== owner.tenantId) {
    return deps.hasPermission(publicPrincipal, ResourceType.AGENT, agent._id, PermissionBits.VIEW);
  }

  const principals = await loadPrincipals(viewerId, viewer, deps);
  let managesAgents = false;
  try {
    managesAgents = await deps.hasCapabilityForPrincipals({
      principals,
      capability: ResourceCapabilityMap[ResourceType.AGENT],
      tenantId: owner.tenantId,
    });
  } catch (error) {
    logger.warn('[imageAuthorization] Agent capability check failed', error);
  }
  return (
    managesAgents ||
    (await deps.hasPermission(principals, ResourceType.AGENT, agent._id, PermissionBits.VIEW))
  );
}

async function resolveImageConfig(
  ownerId: string,
  owner: ImageUser,
  options: ImageAuthorizationOptions,
  deps: ImageAuthorizationDeps,
): Promise<{ secureImageLinks: boolean }> {
  if (!deps.getImageConfig) {
    return {
      secureImageLinks: options.secureImageLinks !== false,
    };
  }
  try {
    const config = await deps.getImageConfig({ userId: ownerId, user: owner });
    return {
      secureImageLinks: config.secureImageLinks !== false,
    };
  } catch (error) {
    logger.warn('[imageAuthorization] Image config resolution failed', error);
    return { secureImageLinks: true };
  }
}

function isStoredUserAvatar(
  imagePath: ImagePath,
  images: AzureImage[],
  owner: ImageUser,
  deps: ImageAuthorizationDeps,
): boolean {
  if (typeof owner.avatar !== 'string') {
    return false;
  }
  const storedAvatar =
    parseImagePath(owner.avatar, deps.getBasePath()) ?? parseImagePath(owner.avatar, '');
  return storedAvatar
    ? storedAvatar.canonicalPath === imagePath.canonicalPath
    : findStoredBlob(images, owner.avatar) != null;
}

/** Leaves the Azure handler a blob to stream, or the answer for a request that may not have one. */
function getAzureAccess(
  blob: string | undefined,
  allowed: boolean,
  auth: ImageAuthResult,
): AzureImageAccess {
  if (blob != null) {
    return { blob };
  }
  if (allowed) {
    return { status: 404 };
  }
  return { status: auth.status === 'missing' ? 401 : 403 };
}

function denyRequest(res: Response, auth: ImageAuthResult): void {
  if (auth.status === 'missing') {
    res.status(401).send('Unauthorized');
    return;
  }
  res.status(403).send('Access Denied');
}

export function authenticateImageBearer(authenticate: RequestHandler): RequestHandler {
  return (req, res, next) => {
    if (!/^Bearer\s+/i.test(req.headers.authorization ?? '')) {
      next();
      return;
    }
    return authenticate(req, res, next);
  };
}

export function mountImages(
  app: IRouter,
  authenticate: RequestHandler,
  validate: RequestHandler,
  serve: RequestHandler,
): void {
  app.use('/images/', authenticateImageBearer(authenticate), validate, serve);
}

export function createImageAuthorizationMiddleware(
  options: ImageAuthorizationOptions,
  deps: ImageAuthorizationDeps,
): RequestHandler {
  if (!deps.getImageConfig && !deps.isTrashedImagePath && options.secureImageLinks === false) {
    return (_req: Request, _res: Response, next: NextFunction): void => next();
  }

  const queued = new Map<string, Promise<ImageUser | null>>();
  function readUser(id: string): Promise<ImageUser | null> {
    const pending = queued.get(id);
    if (pending) {
      return pending;
    }
    const read = new Promise<void>((resolve) => setImmediate(resolve)).then(() => {
      // A request arriving after dispatch must see any intervening credential revocation.
      queued.delete(id);
      return runAsSystem(() => deps.getUserById(id, IMAGE_USER_PROJECTION));
    });
    queued.set(id, read);
    return read;
  }

  return async function authorizeImageRequest(
    req: ImageRequest,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    try {
      const imagePath =
        parseImagePath(req.originalUrl, deps.getBasePath()) ?? parseImagePath(req.originalUrl, '');
      if (!imagePath) {
        if (options.secureImageLinks === false) {
          // Public assets may live outside owner directories. Only forward a path
          // that the static server will interpret without rewriting its segments.
          if (deps.isTrashedImagePath) {
            const raw = req.originalUrl.split(/[?#]/, 1)[0];
            let decoded: string;
            try {
              decoded = decodeURIComponent(raw);
            } catch {
              res.sendStatus(404);
              return;
            }
            if (
              raw.length > MAX_URL_LENGTH ||
              decoded.includes('\\') ||
              decoded.includes('\0') ||
              decoded
                .slice(1)
                .split('/')
                .some((part) => !part || part === '.' || part === '..')
            ) {
              res.sendStatus(404);
              return;
            }
          }
          next();
          return;
        }
        const auth = await authenticateRequest(req, deps);
        denyRequest(res, auth);
        return;
      }

      const paths = getStoredPathCandidates(imagePath);
      const basePath = deps.getBasePath();
      const imagesPromise = deps.getAzureImages?.(imagePath.ownerId, imagePath.filename);
      const isTrashed = async (): Promise<boolean | undefined> => {
        if (!deps.isTrashedImagePath) {
          return undefined;
        }
        const localPaths = basePath ? [...paths, ...paths.map((path) => basePath + path)] : paths;
        const urls = (await imagesPromise)?.map(({ url }) => url) ?? [];
        return deps.isTrashedImagePath(imagePath.ownerId, [...localPaths, ...urls]);
      };
      const [owner, trashed, images = []] = await runAsSystem(() =>
        Promise.all([readUser(imagePath.ownerId), isTrashed(), imagesPromise]),
      );
      if (trashed) {
        res.sendStatus(404);
        return;
      }
      if (!owner) {
        if (options.secureImageLinks === false) {
          next();
          return;
        }
        const auth = await authenticateRequest(req, deps);
        denyRequest(res, auth);
        return;
      }

      // The bearer middleware has already verified this identity. Recheck the
      // fresh viewer record below, just as for a cookie-authenticated request.
      const bearer =
        req.authStrategy === 'jwt' || req.authStrategy === 'openidJwt' ? req.user : undefined;
      const bearerId = bearer?.id;
      const authPromise: Promise<ImageAuthResult> = bearerId
        ? Promise.resolve({
            status: 'authenticated',
            userId: bearerId,
            ...getAuthorizingCredential(req),
          })
        : authenticateRequest(req, deps);
      void authPromise.catch(() => undefined);
      const loadImageConfig = (): Promise<{ secureImageLinks: boolean }> =>
        resolveImageConfig(imagePath.ownerId, owner, options, deps);
      const imageConfig = owner.tenantId
        ? await tenantStorage.run(
            { tenantId: owner.tenantId, userId: imagePath.ownerId },
            loadImageConfig,
          )
        : await runAsSystem(loadImageConfig);
      const { secureImageLinks } = imageConfig;
      // Open links cover local files only: a private container's blob always needs a grant.
      if (!secureImageLinks && images.length === 0) {
        next();
        return;
      }

      if (secureImageLinks) {
        // Static serving must receive the same single-decoded pathname that was authorized.
        req.url = imagePath.canonicalPath.slice('/images'.length);
        res.locals.privateImageCache = true;
      }
      let auth = await authPromise;
      let viewer: ImageUser | null = null;
      if (auth.status === 'authenticated') {
        const { userId } = auth;
        // Bearer sign-in already checked the account. A cookie may only establish a viewer here.
        const [account, blocked] = await Promise.all([
          userId === imagePath.ownerId ? owner : readUser(userId),
          bearerId
            ? false
            : deps.isBanned(userId).catch(() => {
                logger.warn('[imageAuthorization] Account check unavailable');
                return true;
              }),
        ]);
        if (blocked || (account && isAuthUserDeletionFenced(account))) {
          auth = { status: 'missing' };
        } else if (
          !account ||
          (bearerId && bearer?.tenantId !== account.tenantId) ||
          isTokenRetired(auth, account) ||
          isTwoFactorEnrollmentRequired(account)
        ) {
          auth = { status: 'invalid' };
        } else {
          viewer = account;
        }
      }
      const viewerId = auth.status === 'authenticated' ? auth.userId : undefined;
      const isOwner = viewerId === imagePath.ownerId;
      if (isOwner && images.length === 0) {
        next();
        return;
      }

      let allowed = isOwner;
      let blob: string | undefined;
      if (viewerId && viewer && images.length > 0) {
        blob = await findReadableBlob(images, imagePath.ownerId, viewerId, viewer, deps);
        allowed ||= blob != null;
      }

      const authorizeSpecialAvatar = async (): Promise<void> => {
        if (imagePath.agentId) {
          const agent = await findAvatarAgent(imagePath, paths, images, deps);
          if (
            agent &&
            (isOwner || (await canViewAgentAvatar(agent, viewerId, viewer, owner, deps)))
          ) {
            allowed = true;
            blob = findStoredBlob(images, agent.avatar?.filepath);
          }
          return;
        }
        if (
          viewer != null &&
          viewer.tenantId === owner.tenantId &&
          isStoredUserAvatar(imagePath, images, owner, deps)
        ) {
          allowed = true;
          blob = findStoredBlob(images, owner.avatar);
        }
      };
      if (blob == null) {
        await (owner.tenantId
          ? tenantStorage.run(
              { tenantId: owner.tenantId, userId: viewerId ?? imagePath.ownerId },
              authorizeSpecialAvatar,
            )
          : runAsSystem(authorizeSpecialAvatar));
      }

      if (images.length > 0) {
        res.locals.azureImage = getAzureAccess(blob, allowed, auth);
      }
      if (allowed || !secureImageLinks) {
        next();
        return;
      }

      denyRequest(res, auth);
    } catch (error) {
      logger.error('[imageAuthorization] Error authorizing image request', error);
      res.status(500).send('Internal Server Error');
    }
  };
}
