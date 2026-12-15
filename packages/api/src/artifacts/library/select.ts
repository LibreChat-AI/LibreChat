import { createHash } from 'crypto';
import { toLibraryArtifactType } from 'librechat-data-provider';
import type { ArtifactSelector, LibraryArtifactType } from 'librechat-data-provider';
import { findAllArtifacts, readArtifact } from '../update';

/** The parts of a stored message an artifact is read from. */
export interface ArtifactSource {
  text?: string;
  content?: readonly unknown[];
}

type TextPart = { type: 'text'; text: string };

const isTextPart = (part: unknown): part is TextPart =>
  typeof part === 'object' &&
  part != null &&
  (part as { type?: unknown }).type === 'text' &&
  typeof (part as { text?: unknown }).text === 'string';

export interface SelectedArtifact {
  identifier?: string;
  title?: string;
  /** The `type` attribute as the message wrote it. */
  rawType?: string;
  /** The library's type, `null` when the library does not take this kind of artifact. */
  type: LibraryArtifactType | null;
  content: string;
  /** The closing `:::` arrived; a reply cut off mid-artifact leaves it open. */
  complete: boolean;
}

/** What the artifact panel uses when an attribute is missing (`Artifacts/Artifact.tsx`). */
const PANEL_DEFAULTS: ArtifactSelector = {
  identifier: 'lc-no-identifier',
  type: 'unknown',
  title: 'untitled',
};

const ATTRIBUTE = /([A-Za-z_][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`}]+))/g;

const ENTITIES: Record<string, string> = {
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&lt;': '<',
  '&gt;': '>',
  '&amp;': '&',
};

const decode = (value: string): string =>
  value.replace(/&(?:quot|#39|apos|lt|gt|amp);/g, (entity) => ENTITIES[entity] ?? entity);

/** The `{key="value"}` attributes of an artifact's opening line, as remark-directive reads them. */
export function parseArtifactAttributes(openingLine: string): Record<string, string> {
  const open = openingLine.indexOf('{');
  const close = openingLine.lastIndexOf('}');
  if (open === -1 || close <= open) {
    return {};
  }
  const attributes: Record<string, string> = {};
  for (const match of openingLine.slice(open + 1, close).matchAll(ATTRIBUTE)) {
    attributes[match[1]] = decode(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attributes;
}

/** The panel compares types after normalizing them, so `html` and `text/html` are one type. */
const sameType = (left: string, right: string): boolean =>
  (toLibraryArtifactType(left) ?? left.trim().toLowerCase()) ===
  (toLibraryArtifactType(right) ?? right.trim().toLowerCase());

/**
 * The artifact of a stored message that the panel shows for this selector. The panel keys an
 * artifact by its identifier, type and title and keeps the last one of a message with the same
 * key, so the last match wins. Positions are not compared: the panel counts artifacts per text
 * part, while the server reads them across the parts of a message.
 */
export function selectArtifact(
  message: ArtifactSource,
  selector: ArtifactSelector,
): SelectedArtifact | null {
  let found: SelectedArtifact | null = null;
  const content = message.content?.filter(isTextPart);
  for (const boundary of findAllArtifacts({ text: message.text, content })) {
    const read = readArtifact(boundary);
    if (!read) {
      continue;
    }
    const attributes = parseArtifactAttributes(read.openingLine);
    const identifier = attributes.identifier ?? PANEL_DEFAULTS.identifier;
    const title = attributes.title ?? PANEL_DEFAULTS.title;
    const rawType = attributes.type ?? PANEL_DEFAULTS.type;
    if (
      identifier !== selector.identifier ||
      title !== selector.title ||
      !sameType(rawType, selector.type)
    ) {
      continue;
    }
    found = {
      identifier: attributes.identifier || undefined,
      title: attributes.title || undefined,
      rawType: attributes.type || undefined,
      type: toLibraryArtifactType(attributes.type),
      content: read.content,
      complete: read.closed,
    };
  }
  return found;
}

export function hashArtifactContent(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}
