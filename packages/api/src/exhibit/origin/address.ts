import { createHash } from 'node:crypto';

const PLACEHOLDER = '{artifact}';
/** Stands in for the placeholder while the address is parsed. Same shape as a real label. */
const SAMPLE_LABEL = '0'.repeat(32);

export type OriginError =
  | { code: 'missing' }
  | { code: 'invalid_url' }
  /** Artifacts would run on the origin that holds the session. */
  | { code: 'same_origin' }
  | { code: 'invalid_ancestor'; value: string }
  | { code: 'no_ancestors' };

export interface ArtifactOrigin {
  /** Origin that serves this artifact. */
  of: (artifactId: string) => string;
  /** Whether a request host belongs to artifact content, whichever artifact it is for. */
  owns: (host: string) => boolean;
  /** Whether a request host may serve this artifact. */
  serves: (host: string, artifactId: string) => boolean;
  /** Origins that may show artifacts in a frame. */
  ancestors: string[];
  isSecure: boolean;
}

export interface OriginSettings {
  /** `https://artifacts.example.com`, or one host per artifact: `https://{artifact}.example.com`. */
  url?: string;
  frameAncestors?: string[];
  /** Addresses LibreChat itself is reached at. The first is the default frame ancestor. */
  appUrls: string[];
}

/** An origin and nothing else. The value ends up in a policy header, so it is rebuilt, not copied. */
function parseOrigin(value: string): URL | undefined {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  const plain =
    url &&
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    url.pathname === '/' &&
    !url.search &&
    !url.hash &&
    !url.username &&
    !url.password &&
    /^[a-z0-9.:[\]-]+$/.test(url.host);
  return plain ? url : undefined;
}

const labelOf = (artifactId: string): string =>
  createHash('sha256').update(artifactId).digest('hex').slice(0, SAMPLE_LABEL.length);

/**
 * Checks where artifacts may be served from. They are pages written by a model or by another
 * user, so they need an origin of their own; without one the feature stays off.
 */
export function resolveArtifactOrigin({
  url,
  frameAncestors,
  appUrls,
}: OriginSettings): { ok: true; value: ArtifactOrigin } | { ok: false; error: OriginError } {
  if (!url?.trim()) {
    return { ok: false, error: { code: 'missing' } };
  }
  const [before, after, ...more] = url.trim().split(PLACEHOLDER);
  const perArtifact = after !== undefined;
  const sample = parseOrigin(perArtifact ? before + SAMPLE_LABEL + after : before);
  const wholeLabel = /^https?:\/\/$/i.test(before) && after?.startsWith('.') === true;
  if (!sample || more.length > 0 || (perArtifact && !wholeLabel)) {
    return { ok: false, error: { code: 'invalid_url' } };
  }

  const apps = appUrls.flatMap((value) => parseOrigin(new URL(value).origin)?.origin ?? []);
  if (apps.includes(sample.origin)) {
    return { ok: false, error: { code: 'same_origin' } };
  }
  const ancestors: string[] = [];
  for (const value of frameAncestors?.length ? frameAncestors : apps.slice(0, 1)) {
    const ancestor = parseOrigin(value);
    if (!ancestor) {
      return { ok: false, error: { code: 'invalid_ancestor', value } };
    }
    ancestors.push(ancestor.origin);
  }
  if (ancestors.length === 0) {
    return { ok: false, error: { code: 'no_ancestors' } };
  }

  const suffix = sample.host.slice(SAMPLE_LABEL.length);
  const hostOf = (artifactId: string): string =>
    perArtifact ? labelOf(artifactId) + suffix : sample.host;
  return {
    ok: true,
    value: {
      ancestors,
      isSecure: sample.protocol === 'https:',
      of: (artifactId) => `${sample.protocol}//${hostOf(artifactId)}`,
      serves: (host, artifactId) => host.toLowerCase() === hostOf(artifactId),
      owns: (host) => {
        const name = host.toLowerCase();
        return perArtifact
          ? name.endsWith(suffix) && /^[a-f0-9]{32}$/.test(name.slice(0, -suffix.length))
          : name === sample.host;
      },
    },
  };
}
