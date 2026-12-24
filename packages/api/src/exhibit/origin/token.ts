import {
  hkdfSync,
  createHmac,
  createCipheriv,
  timingSafeEqual,
  createDecipheriv,
} from 'node:crypto';

const HOUR_MS = 3_600_000;
const MAX_TOKEN = 1024;
const SECRET = /^[a-f0-9]{64}$/i;
const SHAPE = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/;
const CIPHER = 'aes-256-ctr';
const IV_BYTES = 16;
const KEY_LABEL = 'librechat:exhibit:view:v2';

/** Marks the content of an address for a public link. Servers that do not know it refuse it. */
const LINK_MARK = 'link';
/** And that of one for a shared chat. */
const CHAT_MARK = 'chat';
/** Stands before any of the forms when the version is a live one. */
const LIVE_MARK = 'live';
/** Marks the address of an artifact that is shown inside another. */
const SLOT_MARK = 'slot';
/** And what the page of such a place holds, which is no address and opens nothing by itself. */
const TICKET_MARK = 'ticket';

interface VersionGrant {
  artifactId: string;
  version: number;
  tenantId?: string;
  /**
   * Set for a live version. It changes nothing for a server that knows such versions. One that does
   * not refuses the address because of this.
   */
  live?: true;
}

/** What a view address allows: one person reads one version of one artifact. */
export interface PersonGrant extends VersionGrant {
  /** Who the address was made for. Whether that person may still read it is asked again. */
  userId: string;
  /** What `credentialsOf` said for that person. A new password ends the address. */
  credentials: number;
}

/** Or whoever opens a public link reads the version that the link showed them. */
export interface LinkGrant extends VersionGrant {
  /** Whether the link still works, and for this version, is asked again. */
  linkId: string;
  /** The state of the link that the address was made from. */
  revision: number;
  /** Whether the link followed the live version then, or named this one. */
  newest: boolean;
}

/** Someone who has an account, at the time an address was made for them. */
export type Reader = Pick<PersonGrant, 'userId' | 'credentials' | 'tenantId'>;

/** Or whoever may read a shared chat reads a version that was shared with it. */
export interface ChatGrant extends VersionGrant {
  /** Whether the link of the chat still works, and includes this version, is asked again. */
  shareId: string;
  /** Who reads the chat, perhaps in another tenant. Missing for a visitor without an account. */
  reader?: Reader;
}

export type ViewGrant = PersonGrant | LinkGrant | ChatGrant;

/** One of the places in which the page of a version shows another artifact. */
export interface SlotTicket {
  /** What the page around it was opened with. It says who looks. */
  outer: ViewGrant;
  /** The name that the version has for the place. */
  slot: string;
  /** When the address of the page ends, and with it everything that is shown inside. */
  expires: number;
}

/**
 * Or whoever looks at a page reads the version that is shown inside it. Everything that let them see
 * it there is asked again: the page around it, what it names in this place, and their own access.
 */
export interface SlotGrant extends VersionGrant, SlotTicket {}

/** All that content is served for. */
export type ServedGrant = ViewGrant | SlotGrant;

export interface SignedView {
  token: string;
  expiresAt: Date;
}

export interface ViewTokens {
  sign: (grant: ServedGrant, now?: number) => SignedView;
  /** The grant, or nothing when the token is forged, damaged or expired. */
  verify: (token: string, now?: number) => ServedGrant | undefined;
  /** For a place in the page that this address opened. It ends when the address does. */
  signTicket: (token: string, slot: string, now?: number) => string | undefined;
  /** Takes no address, and `verify` takes no ticket. */
  verifyTicket: (token: string, now?: number) => SlotTicket | undefined;
}

interface Keys {
  cipher: Buffer;
  mac: Buffer;
}

interface Opened<Grant = ViewGrant> {
  grant: Grant;
  expires: number;
}

const viewContent = ({ live, ...grant }: ViewGrant, expires: number): unknown[] =>
  live ? [LIVE_MARK, formOf(grant, expires)] : formOf(grant, expires);

/** The tenant is that of the page around it. */
const contentOf = (grant: ServedGrant, expires: number): unknown[] =>
  'slot' in grant
    ? [SLOT_MARK, grant.slot, grant.artifactId, grant.version, viewContent(grant.outer, expires)]
    : viewContent(grant, expires);

const formOf = (grant: ViewGrant, expires: number): unknown[] => {
  const { artifactId, version, tenantId = null } = grant;
  if ('shareId' in grant) {
    const { shareId, reader } = grant;
    const who = reader ? [reader.userId, reader.credentials, reader.tenantId ?? null] : null;
    return [CHAT_MARK, shareId, who, artifactId, version, expires, tenantId];
  }
  return 'linkId' in grant
    ? [
        LINK_MARK,
        grant.linkId,
        grant.revision,
        grant.newest,
        artifactId,
        version,
        expires,
        tenantId,
      ]
    : [artifactId, version, expires, tenantId, grant.userId, grant.credentials];
};

function parseVersion(value: unknown[]): { to: VersionGrant; expires: number } | undefined {
  const [artifactId, version, expires, tenantId] = value;
  if (
    typeof artifactId !== 'string' ||
    typeof version !== 'number' ||
    typeof expires !== 'number' ||
    (tenantId !== null && typeof tenantId !== 'string')
  ) {
    return undefined;
  }
  return { to: { artifactId, version, ...(tenantId !== null && { tenantId }) }, expires };
}

function parseLinkGrant([, linkId, revision, newest, ...rest]: unknown[]): Opened | undefined {
  const shown = parseVersion(rest);
  if (
    !shown ||
    typeof linkId !== 'string' ||
    typeof revision !== 'number' ||
    typeof newest !== 'boolean'
  ) {
    return undefined;
  }
  return { grant: { linkId, revision, newest, ...shown.to }, expires: shown.expires };
}

function parseReader(value: unknown): Reader | undefined {
  const [userId, credentials, tenantId]: unknown[] = Array.isArray(value) ? value : [];
  if (
    typeof userId !== 'string' ||
    typeof credentials !== 'number' ||
    (tenantId !== null && typeof tenantId !== 'string')
  ) {
    return undefined;
  }
  return { userId, credentials, ...(tenantId !== null && { tenantId }) };
}

function parseChatGrant([, shareId, who, ...rest]: unknown[]): Opened | undefined {
  const shown = parseVersion(rest);
  const reader = parseReader(who);
  if (!shown || typeof shareId !== 'string' || (who !== null && !reader)) {
    return undefined;
  }
  return { grant: { shareId, ...(reader && { reader }), ...shown.to }, expires: shown.expires };
}

function parsePersonGrant(value: unknown[]): Opened | undefined {
  const shown = parseVersion(value);
  const [userId, credentials] = value.slice(4);
  if (!shown || typeof userId !== 'string' || typeof credentials !== 'number') {
    return undefined;
  }
  return { grant: { userId, credentials, ...shown.to }, expires: shown.expires };
}

function parseContent(value: unknown[]): Opened<ServedGrant> | undefined {
  const [mark, slot, artifactId, version, around] = value;
  if (mark !== SLOT_MARK) {
    return parseView(value);
  }
  const opened = Array.isArray(around) ? parseView(around) : undefined;
  if (
    !opened ||
    typeof slot !== 'string' ||
    typeof artifactId !== 'string' ||
    typeof version !== 'number'
  ) {
    return undefined;
  }
  const { grant: outer, expires } = opened;
  const { tenantId } = outer;
  return {
    grant: {
      slot,
      expires,
      outer,
      artifactId,
      version,
      ...(tenantId !== undefined && { tenantId }),
    },
    expires,
  };
}

function parseTicket([mark, slot, around]: unknown[]): Opened<SlotTicket> | undefined {
  const opened = mark === TICKET_MARK && Array.isArray(around) ? parseView(around) : undefined;
  return opened && typeof slot === 'string'
    ? { grant: { slot, outer: opened.grant, expires: opened.expires }, expires: opened.expires }
    : undefined;
}

function parseView(value: unknown[]): Opened | undefined {
  const [mark, inner] = value;
  if (mark !== LIVE_MARK || !Array.isArray(inner)) {
    return parseForm(value);
  }
  const opened = parseForm(inner);
  return opened && { ...opened, grant: { ...opened.grant, live: true } };
}

function parseForm(value: unknown[]): Opened | undefined {
  /** The second place of a person's form is a number, whatever the artifact is called. */
  if (typeof value[1] !== 'string') {
    return parsePersonGrant(value);
  }
  if (value[0] === CHAT_MARK) {
    return parseChatGrant(value);
  }
  return value[0] === LINK_MARK ? parseLinkGrant(value) : undefined;
}

/**
 * Signs the addresses that artifact content is loaded from. The frame that loads it has no
 * session, so the address says which person, link or shared chat it was made for. Nothing is stored:
 * every replica derives the same keys.
 *
 * The artifact can read its own address and must not learn who looks at it, or which link was
 * opened, so the content is encrypted. The signature of the plain text is also the start value of
 * the encryption (as in SIV, RFC 5297): the same content gives the same address and no start value
 * is used for two.
 *
 * The expiry is rounded up to an hour and one more is added. Addresses handed out within the
 * same hour are therefore identical, which lets the browser reuse what it has cached.
 */
export function createViewTokens(secrets: {
  current?: string;
  /** Still accepted after a rotation, never used to sign. */
  previous?: string;
}): ViewTokens | undefined {
  const { current, previous } = secrets;
  if (!current || !SECRET.test(current)) {
    return undefined;
  }
  const derive = (secret: string): Keys => {
    const bytes = Buffer.from(
      hkdfSync('sha256', Buffer.from(secret, 'hex'), Buffer.alloc(32), KEY_LABEL, 64),
    );
    return { cipher: bytes.subarray(0, 32), mac: bytes.subarray(32) };
  };
  const signer = derive(current);
  const keys = previous && SECRET.test(previous) ? [signer, derive(previous)] : [signer];
  const sealOf = ({ mac }: Keys, payload: Buffer): Buffer =>
    createHmac('sha256', mac).update(payload).digest();
  const open = ({ cipher }: Keys, sealed: Buffer, seal: Buffer): Buffer => {
    const decipher = createDecipheriv(CIPHER, cipher, seal.subarray(0, IV_BYTES));
    return Buffer.concat([decipher.update(sealed), decipher.final()]);
  };

  const endAfter = (now: number): number => (Math.ceil(now / HOUR_MS) + 1) * HOUR_MS;
  const write = (content: unknown[]): string => {
    const payload = Buffer.from(JSON.stringify(content));
    const seal = sealOf(signer, payload);
    const cipher = createCipheriv(CIPHER, signer.cipher, seal.subarray(0, IV_BYTES));
    const sealed = Buffer.concat([cipher.update(payload), cipher.final()]);
    return `${sealed.toString('base64url')}.${seal.toString('base64url')}`;
  };
  function read<Grant>(
    token: string,
    now: number,
    parse: (content: unknown[]) => Opened<Grant> | undefined,
  ): Opened<Grant> | undefined {
    const match = token.length <= MAX_TOKEN ? SHAPE.exec(token) : null;
    if (!match) {
      return undefined;
    }
    const [sealed, seal] = [match[1], match[2]].map((part) => Buffer.from(part, 'base64url'));
    /** Nothing is made of the text before its signature is known to be ours. */
    const payload = keys
      .map((key) => ({ key, text: open(key, sealed, seal) }))
      .find(({ key, text }) => timingSafeEqual(sealOf(key, text), seal))?.text;
    const content: unknown = payload && JSON.parse(payload.toString('utf8'));
    const opened = Array.isArray(content) ? parse(content) : undefined;
    return opened && opened.expires > now ? opened : undefined;
  }

  return {
    sign(grant, now = Date.now()) {
      const expires = 'slot' in grant ? grant.expires : endAfter(now);
      return { token: write(contentOf(grant, expires)), expiresAt: new Date(expires) };
    },
    verify: (token, now = Date.now()) => read(token, now, parseContent)?.grant,
    signTicket(token, slot, now = Date.now()) {
      const page = read(token, now, parseView);
      return page && write([TICKET_MARK, slot, viewContent(page.grant, page.expires)]);
    },
    verifyTicket: (token, now = Date.now()) => read(token, now, parseTicket)?.grant,
  };
}
