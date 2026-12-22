import { isUtf8 } from 'node:buffer';
import type { ArtifactFileInput, ArtifactFileSource } from '@librechat/data-schemas';
import type { FiltersConfig } from 'librechat-data-provider';
import type { TextContentFragment } from '~/protection/types';
import {
  hasActiveFilePolicy,
  UninspectableFileError,
  getBlockedUninspectableFileField,
} from '~/protection/files';
import { extractFileContent } from '~/protection/adapters/submissions';
import { ContentFilterError } from '~/middleware/contentFilter';
import { inspectContent } from '~/protection/runtime';
import { isBinaryBuffer } from '~/skills/binary';

export interface ScreenedInput {
  /** Titles and labels. */
  names?: (string | null | undefined)[];
  /** Descriptions and reasons. */
  texts?: (string | null | undefined)[];
  files?: ArtifactFileInput[];
}

/**
 * Applies the deployment's `filters.files` rules to what a user is about to store, the way
 * they apply to an uploaded file: paths and titles as names, text as content, and anything
 * that is not text as uninspectable. Throws the error the other upload routes answer with.
 */
export function assertArtifactAllowed(
  filters: FiltersConfig | undefined,
  { names = [], texts = [], files = [] }: ScreenedInput,
): void {
  if (!hasActiveFilePolicy(filters)) {
    return;
  }
  const fragments: TextContentFragment[] = [];
  for (const name of names) {
    if (name) {
      fragments.push(...extractFileContent({ name }));
    }
  }
  for (const text of texts) {
    if (text) {
      fragments.push(...extractFileContent({ content: text, text }));
    }
  }
  for (const { path, content } of files) {
    const field = getBlockedUninspectableFileField(filters, ['content', 'extracted_text']);
    if (field && isBinaryBuffer(Buffer.from(content))) {
      throw new UninspectableFileError(field);
    }
    const text = typeof content === 'string' ? content : undefined;
    fragments.push(...extractFileContent({ name: path, content: text, text }));
  }
  const finding = inspectContent(fragments, { filters });
  if (finding) {
    throw new ContentFilterError(finding);
  }
}

/**
 * The same for files that another artifact has stored: the rules can differ for the person who
 * copies them. One at a time, so that a large artifact is never all in memory, and only where
 * there are rules.
 */
export async function assertArtifactSourcesAllowed(
  filters: FiltersConfig | undefined,
  files: readonly ArtifactFileSource[],
): Promise<void> {
  if (!hasActiveFilePolicy(filters)) {
    return;
  }
  for (const { path, load } of files) {
    const content = Buffer.from(await load());
    assertArtifactAllowed(filters, {
      files: [{ path, content: isUtf8(content) ? content.toString() : content }],
    });
  }
}
