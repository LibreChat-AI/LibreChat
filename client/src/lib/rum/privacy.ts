import {
  PRODUCT_SESSION_HEADER,
  PRODUCT_SUBMISSION_HEADER,
  RUM_WITHHOLD_MESSAGE_BODIES_HEADER,
} from 'librechat-data-provider';
import type { RumRecorderConfig } from '@hyperdx/otel-web-session-recorder';
import type { RumOtelWebExporterOptions } from '@hyperdx/otel-web';

type ReplayPlugin = NonNullable<RumRecorderConfig['plugins']>[number];
type ReplayEvent = Parameters<NonNullable<ReplayPlugin['eventProcessor']>>[0];
type SnapshotNode = Extract<ReplayEvent, { type: 2 }>['data']['node'];
type MutationData = Extract<Extract<ReplayEvent, { type: 3 }>['data'], { source: 0 }>;
type StyleAttributes = Exclude<
  MutationData['attributes'][number]['attributes'][string],
  string | null
>;
type SpanAttributes = Parameters<
  NonNullable<RumOtelWebExporterOptions['onAttributesSerializing']>
>[0];

const AUTH_ROUTE = /\/(?:login|register|forgot-password|reset-password|verify|oauth)(?:\/|$)/i;
/** rrweb records the address of a frame it cannot read as `rr_src`, exactly as the page wrote it. */
const URL_ATTRIBUTE =
  /^(?:data-|rr_)?(?:href|src|url|uri|action|formaction|poster|cite|background|data|xlink:href)$/i;
/** An artifact's address holds a signed token in its path, and whoever has it can read the artifact. */
const ARTIFACT_TOKEN = /\/exhibit\/[\w-]+\.[\w-]{43}(?=\/|$)/;
/** The id in the address of an artifact's public link is the link's secret. */
const PUBLIC_LINK = /\/share\/artifact\/[^/?#]+/;

const withoutSecrets = (path: string): string =>
  path
    .replace(ARTIFACT_TOKEN, '/exhibit/redacted')
    .replace(PUBLIC_LINK, '/share/artifact/redacted');
const URL_SPAN_ATTRIBUTE = /url|uri|href|referr?er|^http\.target$|location/i;
const HEADER_SPAN_ATTRIBUTE = /^http\.(?:request|response)\.header\.(.+)$/i;
const RESPONSE_HEADER_SPAN_ATTRIBUTE = /^http\.response\.header\.(.+)$/i;
const CREDENTIAL_HEADER = /authorization|cookie|apikey|token|signature/i;
/** The SDK lowercases header names and replaces hyphens with underscores. */
const normalizeHeader = (name: string) => name.replace(/[-_]/g, '').toLowerCase();
const RUM_WITHHOLD_HEADER = normalizeHeader(RUM_WITHHOLD_MESSAGE_BODIES_HEADER);
/** Internal headers stay out of exported RUM spans. */
const PRODUCT_HEADERS = new Set(
  [PRODUCT_SESSION_HEADER, PRODUCT_SUBMISSION_HEADER, RUM_WITHHOLD_MESSAGE_BODIES_HEADER].map(
    normalizeHeader,
  ),
);
const BODY_SPAN_ATTRIBUTE = /^http\.(?:request|response)\.body$/i;
const CREDENTIAL_ROUTES = [
  /\/api\/schedules\/runs\/[^/]+\/(?:pause|stop|stream)\/?$/i,
  // Private fixed-run replay carries owner-only text even with network body capture enabled.
  /\/api\/agents\/chat\/fixed\/dispatch\/?$/i,
  /\/api\/agents\/chat\/fixed\/stream\/[^/]+\/?$/i,
  // Owner-view message text for a conversation.
  /\/api\/messages\/.+\/owner-text\/*$/i,
  /\/oauth\/(?:google|facebook|openid|github|discord|apple|saml)(?:\/callback)?\/?$/i,
  /\/api\/(?:auth|keys|api-keys)(?:\/|$)/i,
  // The current user's profile: email, name, username and provider ids.
  // Express also serves it with a doubled trailing slash, as /api/user//.
  /\/api\/user\/{0,2}$/i,
  /\/api\/user\/(?:verify|email)(?:\/|$)/i,
  /\/api\/user\/(?:plugins|delete)\/?$/i,
  /\/api\/admin\/(?:login|oauth|config)(?:\/|$)/i,
  /\/api\/admin\/langfuse\/connection(?:\/|$)/i,
  /\/api\/admin\/skills\/sync\/credentials(?:\/|$)/i,
  /\/api\/admin\/events\/connections(?:\/install)?\/?$/i,
  /\/api\/agents\/events\/setup\/connections(?:\/install)?\/?$/i,
  // Adding a webhook source and rotating its secret answer with the secret.
  /\/api\/agents\/events\/setup\/sources(?:\/[^/]+\/rotate)?\/?$/i,
  // Adding a GitHub token connection posts the token.
  /\/api\/agents\/events\/setup\/tokens\/?$/i,
  /\/api\/agents\/session-handoff(?:\/|$)/i,
  /\/api\/admin\/code-environments\/[^/]+\/pairings\/?$/i,
  /\/api\/mcp\/(?:oauth|servers)(?:\/|$)/i,
  /\/api\/mcp\/[^/]+\/oauth(?:\/|$)/i,
  // What the user saved for a server, such as an account or workspace name.
  /\/api\/mcp\/[^/]+\/auth-values\/?$/i,
  /\/api\/actions\/[^/]+\/oauth(?:\/|$)/i,
  /\/api\/agents\/actions(?:\/|$)/i,
  // The secrets of an agent, and the values people save for them.
  /\/api\/agents\/(?:[^/]+\/)?secrets(?:\/|$)/i,
  /\/api\/pull-requests\/oauth(?:\/|$)/i,
  /\/api\/integrations\/(?:oauth|[^/]+\/connect)(?:\/|$)/i,
  /\/api\/code-environments\/pairings\/?$/i,
  /\/api\/code-environments\/setup\/(?:start|poll|cancel|complete)\/?$/i,
  /\/api\/channels\/discord\/(?:apps|connect|oauth\/callback|control\/\d+\/interaction)\/?$/i,
  /\/api\/channels\/workspaces\/(?:apps|oauth)(?:\/|$)/i,
  /\/api\/channels\/workspaces\/connect\/?$/i,
  /\/api\/channels\/links\/(?:preview|accept)\/?$/i,
  /\/api\/agents\/[^/]+\/channels\/[^/]+\/?$/i,
  // Answers with the signed address of an artifact, which is enough to read it.
  /\/api\/artifacts\/[^/]+\/versions\/[^/]+\/view\/?$/i,
  // The same for one that is shown inside another. The request holds what it is exchanged for.
  /\/api\/artifacts\/embeds\/?$/i,
  /\/api\/share\/artifact\/[^/]+\/embeds\/?$/i,
  /\/api\/share\/[^/]+\/artifacts\/embeds\/?$/i,
  // An open page sends the signed addresses of what it shows, to ask whether it may go on.
  /\/api\/share\/artifact\/[^/]+\/check\/?$/i,
  /\/api\/share\/[^/]+\/artifacts\/[^/]+\/versions\/[^/]+\/check\/?$/i,
  // A report holds what the page says, which can include that address. The server removes it later.
  /\/api\/artifacts\/[^/]+\/versions\/[^/]+\/report\/?$/i,
  // What a live artifact reads for a person, and what it asks them.
  /\/api\/artifacts\/[^/]+\/versions\/[^/]+\/(?:calls|consent|records)\/?$/i,
  // The id of a public link is its address: anyone who has it can open the artifact. A change
  // sends the id it saw, and every answer, also a conflict, carries the link.
  /\/api\/artifacts\/[^/]+\/link\/?$/i,
  // A visitor's answer holds the signed address of the artifact, as does that of a shared chat.
  /\/api\/share\/artifact\/[^/]+\/?$/i,
  /\/api\/share\/[^/]+\/artifacts\/[^/]+\/versions\/[^/]+\/?$/i,
];

/** Routes carrying chat text; their bodies are left out when message redaction is active. */
const MESSAGE_TEXT_ROUTES = [
  // Scheduled chat prompts and run streams.
  /\/api\/schedules(?:\/|$)/i,
  // Chat turns, streams, status, steering, queued turns, compaction and abort.
  /\/api\/agents\/chat(?:\/|$)/i,
  // Agents API completions, responses, events, reviews and A2A turns.
  /\/api\/agents\/v1\/(?:chat\/completions|responses|events)(?:\/|$)/i,
  /\/api\/agents\/responses(?:\/|$)/i,
  /\/api\/agents\/a2a\/v1(?:\/|$)/i,
  // Event subscription prompts and test runs.
  /\/api\/agents\/events\/subscriptions(?:\/|$)/i,
  // Message text, edits, branches, playground, tool parts, feedback and search results.
  /\/api\/messages(?:\/|$)/i,
  // Conversation forks, duplicates, imports and subagent threads.
  /\/api\/convos\/(?:fork|duplicate|import)(?:\/|$)/i,
  /\/api\/convos\/.+\/subagents(?:\/|$)/i,
  // Project-shared chats, continuations and shared file previews.
  /\/api\/projects\/.+\/chats(?:\/|$)/i,
  // Conversation trace records carrying model inputs and outputs.
  /\/api\/traces\/.+\/records(?:\/|$)/i,
  // Insights conversation rows carrying each conversation's first user message.
  /\/api\/insights\/conversations(?:\/|$)/i,
  // Direct tool calls and MCP App widget tool calls from a message.
  /\/api\/agents\/tools\/(?:calls|.+\/call)\/*$/i,
  /\/api\/mcp\/app-tool-call\/*$/i,
  // Speech transcription and synthesis carrying spoken and read message text.
  /\/api\/files\/speech\/(?:stt|tts(?:\/manual)?)\/*$/i,
  // Shared chats, forks, shared files and public artifact links.
  /\/api\/share(?:\/|$)/i,
];

const SEARCH_BODY_ROUTE = /\/api\/(?:messages|convos)\/{0,2}$/i;

function requestUrl(attributes: SpanAttributes): URL | undefined {
  const value = attributes['http.url'];
  if (typeof value !== 'string') return;
  try {
    return new URL(value, 'https://librechat.invalid');
  } catch {
    return;
  }
}

function decodedPath(url: URL): string {
  try {
    return decodeURIComponent(url.pathname);
  } catch {
    return url.pathname;
  }
}

/** Match the request URL, not the current page, so buffered auth calls stay protected. */
export function isCredentialRequest(attributes: SpanAttributes): boolean {
  const url = requestUrl(attributes);
  if (!url) return false;
  const path = decodedPath(url);
  return CREDENTIAL_ROUTES.some((route) => route.test(path));
}

function spanWithholdsMessageBodies(attributes: SpanAttributes): boolean {
  for (const [key, value] of Object.entries(attributes)) {
    const header = RESPONSE_HEADER_SPAN_ATTRIBUTE.exec(key)?.[1];
    if (!header || normalizeHeader(header) !== RUM_WITHHOLD_HEADER) continue;
    if (value === '1' || (Array.isArray(value) && value.some((entry) => entry === '1'))) {
      return true;
    }
  }
  return false;
}

/** Classify before URL sanitization removes the search key. */
export function withholdNetworkBody(
  attributes: SpanAttributes,
  withholdMessageBodies = false,
): boolean {
  const url = requestUrl(attributes);
  if (!url) return false;
  const path = decodedPath(url);
  if (CREDENTIAL_ROUTES.some((route) => route.test(path))) return true;
  if (
    (withholdMessageBodies || spanWithholdsMessageBodies(attributes)) &&
    MESSAGE_TEXT_ROUTES.some((route) => route.test(path))
  ) {
    return true;
  }
  if (!SEARCH_BODY_ROUTE.test(path)) return false;
  for (const key of url.searchParams.keys()) {
    if (key === 'search' || key.startsWith('search[')) return true;
  }
  return false;
}

export function isReplayRouteAllowed(pathname: string): boolean {
  try {
    return pathname !== '/' && !AUTH_ROUTE.test(decodeURI(pathname));
  } catch {
    return false;
  }
}

/**
 * Preserve URL origin/path while dropping query strings, fragments, URL credentials, the tokens
 * of artifact addresses and the ids of artifacts' public links.
 */
export function sanitizeTelemetryUrl(value: string): string {
  const trimmed = value.trim();
  if (/^(?:data|javascript):/i.test(trimmed)) return '[redacted]';
  try {
    const url = new URL(value, 'https://librechat.invalid');
    url.search = '';
    url.hash = '';
    url.username = '';
    url.password = '';
    url.pathname = withoutSecrets(url.pathname);
    if (trimmed.startsWith('//')) return `//${url.host}${url.pathname}`;
    if (/^[a-z][a-z\d+.-]*:/i.test(trimmed)) return url.href;
    return withoutSecrets(trimmed.split(/[?#]/, 1)[0]);
  } catch {
    return '[redacted]';
  }
}

export function sanitizeUrlReferences(value: string): string {
  return value
    .replace(
      /url\(\s*(['"]?)(.*?)\1\s*\)/gi,
      (_match, quote: string, url: string) => `url(${quote}${sanitizeTelemetryUrl(url)}${quote})`,
    )
    .replace(/https?:\/\/[^\s"'<>)]*/gi, (url) => sanitizeTelemetryUrl(url));
}

function sanitizeAttributes(
  attributes: Record<string, string | number | boolean | null | StyleAttributes>,
): void {
  for (const [key, value] of Object.entries(attributes)) {
    if (value != null && typeof value === 'object') {
      for (const [property, style] of Object.entries(value)) {
        if (typeof style === 'string') value[property] = sanitizeUrlReferences(style);
        else if (Array.isArray(style))
          value[property] = [sanitizeUrlReferences(style[0]), style[1]];
      }
      continue;
    }
    if (typeof value !== 'string') continue;
    if (key.toLowerCase() === 'srcdoc') {
      attributes[key] = '';
    } else if (URL_ATTRIBUTE.test(key)) {
      attributes[key] = sanitizeTelemetryUrl(value);
    } else if (/^(?:data-)?srcset$/i.test(key)) {
      // Commas in URL values make srcset ambiguous; omit sensitive sets instead of leaking fragments.
      if (/data:|[?#@]/i.test(value)) {
        attributes[key] = '[redacted]';
        continue;
      }
      attributes[key] = value
        .split(',')
        .map((candidate) => {
          const [url, ...descriptor] = candidate.trim().split(/\s+/);
          return [
            sanitizeTelemetryUrl(url),
            ...descriptor.filter((entry) => /^\d+(?:\.\d+)?[wx]$/.test(entry)),
          ].join(' ');
        })
        .join(', ');
    } else {
      attributes[key] = sanitizeUrlReferences(value);
    }
  }
}

function sanitizeNodes(root: SnapshotNode): void {
  const pending = [root];
  while (pending.length) {
    const node = pending.pop();
    if (!node) continue;
    if ('attributes' in node) sanitizeAttributes(node.attributes);
    if ('childNodes' in node) pending.push(...node.childNodes);
    // The recorder does not mark which text is CSS. Page text is masked before it gets here.
    if (node.type === 3) {
      node.textContent = sanitizeUrlReferences(node.textContent);
    }
  }
}

function sanitizeRules(rules: { rule: string }[] = []): void {
  for (const entry of rules) entry.rule = sanitizeUrlReferences(entry.rule);
}

/** Runs inside rrweb before its event is serialized, chunked or queued by the recorder. */
export function sanitizeReplayEvent(event: ReplayEvent, pathname: string): ReplayEvent {
  if (!isReplayRouteAllowed(pathname)) {
    return { type: 0, timestamp: event.timestamp, data: {} };
  }
  if (event.type === 4) {
    let allowed = false;
    try {
      allowed = isReplayRouteAllowed(
        new URL(event.data.href, 'https://librechat.invalid').pathname,
      );
    } catch {
      // Malformed metadata is not useful enough to risk forwarding an unparsed URL.
    }
    if (!allowed) {
      return { type: 0, timestamp: event.timestamp, data: {} };
    }
    event.data.href = sanitizeTelemetryUrl(event.data.href);
  } else if (event.type === 2) {
    sanitizeNodes(event.data.node);
  } else if (event.type === 3 && event.data.source === 0) {
    for (const addition of event.data.adds) sanitizeNodes(addition.node);
    for (const attribute of event.data.attributes) sanitizeAttributes(attribute.attributes);
    for (const text of event.data.texts) {
      if (text.value != null) text.value = sanitizeUrlReferences(text.value);
    }
  } else if (event.type === 3 && event.data.source === 8) {
    const { adds, replace, replaceSync } = event.data;
    sanitizeRules(adds);
    if (replace != null) event.data.replace = sanitizeUrlReferences(replace);
    if (replaceSync != null) event.data.replaceSync = sanitizeUrlReferences(replaceSync);
  } else if (event.type === 3 && event.data.source === 13 && event.data.set?.value != null) {
    event.data.set.value = sanitizeUrlReferences(event.data.set.value);
  } else if (event.type === 3 && event.data.source === 15) {
    for (const style of event.data.styles ?? []) sanitizeRules(style.rules);
  }
  return event;
}

export function createReplayPrivacyPlugin(getPathname: () => string): ReplayPlugin {
  return {
    name: 'librechat-url-privacy',
    options: undefined,
    // rrweb's plugin type permits arbitrary extensions, but this plugin only preserves/redacts events.
    eventProcessor: <TExtend>(event: ReplayEvent) =>
      sanitizeReplayEvent(event, getPathname()) as ReplayEvent & TExtend,
  };
}

/**
 * Remove credential and product correlation headers and protected bodies before export,
 * including buffered spans.
 */
export function sanitizeSpanAttributes(
  attributes: SpanAttributes,
  redactBody = false,
  withholdMessageBodies = false,
): SpanAttributes {
  const removeBody = redactBody || withholdNetworkBody(attributes, withholdMessageBodies);
  return Object.fromEntries(
    Object.entries(attributes)
      .filter(([key]) => {
        if (removeBody && BODY_SPAN_ATTRIBUTE.test(key)) return false;
        const header = HEADER_SPAN_ATTRIBUTE.exec(key)?.[1];
        if (!header) return true;
        const name = normalizeHeader(header);
        return !CREDENTIAL_HEADER.test(name) && !PRODUCT_HEADERS.has(name);
      })
      .map(([key, value]) => {
        if (URL_SPAN_ATTRIBUTE.test(key)) {
          if (/(?:^|\.)query$|(?:^|\.)fragment$/i.test(key)) return [key, ''];
          if (typeof value === 'string') return [key, sanitizeTelemetryUrl(value)];
          if (Array.isArray(value)) {
            return [
              key,
              value.map((entry) =>
                typeof entry === 'string' ? sanitizeTelemetryUrl(entry) : entry,
              ),
            ];
          }
        }
        return [key, typeof value === 'string' ? sanitizeUrlReferences(value) : value];
      }),
  );
}
