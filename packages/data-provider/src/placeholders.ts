import { ContentTypes } from './types/runs';

/** A file of a message with the places in the content that it stands for. */
export interface PlacedFile {
  parts?: number[];
}

/** What an API question stores in the place of a file that it sent. */
const PLACEHOLDER = /^(?:\[Image\]|\[File: [^]*\])$/;

function isPlaceholder(part: unknown): boolean {
  if (part == null || typeof part !== 'object' || !('type' in part) || !('text' in part)) {
    return false;
  }
  return (
    part.type === ContentTypes.TEXT && typeof part.text === 'string' && PLACEHOLDER.test(part.text)
  );
}

/** Places come from storage or an import. One that holds no placeholder is ignored, so a text that
 *  was edited stays. */
function findPlaces(content: readonly unknown[], files: readonly unknown[]): Set<number> {
  const places = new Set<number>();
  for (const file of files) {
    const parts = file != null && typeof file === 'object' && 'parts' in file ? file.parts : [];
    for (const place of Array.isArray(parts) ? parts : []) {
      if (Number.isSafeInteger(place) && isPlaceholder(content[place])) {
        places.add(place);
      }
    }
  }
  return places;
}

/**
 * The content of a message without the placeholders of `files`, which are shown or sent beside it.
 * Every other part keeps its place, so an index still points into the stored content.
 *
 * The same array comes back when there is nothing to leave out.
 */
export function withoutFilePlaceholders<T>(
  content: T[] | undefined,
  files: readonly unknown[] | null | undefined,
): T[] | undefined {
  if (!Array.isArray(content) || !Array.isArray(files) || !files.length) {
    return content;
  }
  const places = findPlaces(content, files);
  if (!places.size) {
    return content;
  }
  const shown = new Array<T>(content.length);
  content.forEach((part, index) => {
    if (!places.has(index)) {
      shown[index] = part;
    }
  });
  return shown;
}

/** Files without the places they had in one message, for a message with other content. */
export function withoutFilePlaces<T extends object>(files: readonly T[]): Omit<T, 'parts'>[] {
  return files.map((file) => {
    if (!('parts' in file)) {
      return file;
    }
    const { parts: _parts, ...rest } = file;
    return rest;
  });
}
