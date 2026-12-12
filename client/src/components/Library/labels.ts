import { LibraryErrorCodes } from 'librechat-data-provider';
import type { LibraryErrorCode, LibraryArtifactType } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks/useLocalize';

export const TYPE_LABELS: Record<LibraryArtifactType, TranslationKeys> = {
  'text/html': 'com_ui_artifact_format_html',
  'application/vnd.react': 'com_ui_artifact_format_react',
  'image/svg+xml': 'com_ui_artifact_format_svg',
  'application/vnd.mermaid': 'com_ui_artifact_format_diagram',
  'text/markdown': 'com_ui_artifact_format_markdown',
};

/** What a refused publish tells the author, by the server's code. */
export const PUBLISH_ERRORS: Partial<Record<LibraryErrorCode, TranslationKeys>> = {
  [LibraryErrorCodes.titleRequired]: 'com_ui_library_error_title',
  [LibraryErrorCodes.messageNotFound]: 'com_ui_library_error_message',
  [LibraryErrorCodes.temporaryChat]: 'com_ui_library_error_temporary',
  [LibraryErrorCodes.artifactNotFound]: 'com_ui_library_error_artifact',
  [LibraryErrorCodes.unsupportedType]: 'com_ui_library_error_type',
  [LibraryErrorCodes.incomplete]: 'com_ui_library_error_incomplete',
  [LibraryErrorCodes.empty]: 'com_ui_library_error_empty',
  [LibraryErrorCodes.tooLarge]: 'com_ui_library_error_size',
};
