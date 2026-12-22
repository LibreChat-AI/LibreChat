const OBJECT_ID = /^[0-9a-f]{24}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function normalizeSegment(
  segment: string,
  previous: string | undefined,
  beforePrevious: string | undefined,
): string {
  /** The public link of an artifact: `share/artifact/:linkId`, on the page and on the API. */
  if (previous === 'share' && segment === 'artifact') {
    return segment;
  }

  if (previous === 'artifact' && beforePrevious === 'share') {
    return ':linkId';
  }

  if (previous === 'c' && segment === 'new') {
    return segment;
  }

  if (previous === 'c') {
    return ':conversationId';
  }

  if (previous === 'share') {
    return ':shareId';
  }

  if (UUID.test(segment) || OBJECT_ID.test(segment)) {
    return ':id';
  }

  return segment;
}

export function normalizeRumPath(pathname: string): string {
  const segments = pathname.split('/').filter(Boolean);
  if (segments.length === 0) {
    return '/';
  }

  return `/${segments
    .map((segment, index) => normalizeSegment(segment, segments[index - 1], segments[index - 2]))
    .join('/')}`;
}
