import { useMemo } from 'react';
import type { ReactElement } from 'react';
import {
  CONFIG_HTML_LINK_ATTR,
  CONFIG_HTML_MEDIA_ATTR,
  CONFIG_HTML_MEDIA_TAGS,
  CONFIG_HTML_RICH_TEXT_TAGS,
  createConfigHtmlSanitizer,
  createConfigHtmlTextSanitizer,
} from '~/utils/configHtml';
import { insertUserName } from '~/utils/name';

const sanitizeDescription = createConfigHtmlSanitizer({
  allowedTags: CONFIG_HTML_RICH_TEXT_TAGS,
  allowedAttr: CONFIG_HTML_LINK_ATTR,
});
const sanitizeMediaDescription = createConfigHtmlSanitizer({
  allowedTags: CONFIG_HTML_MEDIA_TAGS,
  allowedAttr: CONFIG_HTML_MEDIA_ATTR,
});
const sanitizeDescriptionText = createConfigHtmlTextSanitizer();
const descriptionHtmlTags = new Set<string>([
  ...CONFIG_HTML_RICH_TEXT_TAGS,
  ...CONFIG_HTML_MEDIA_TAGS,
]);

export function isHtmlDescription(description?: string | null): boolean {
  const firstTag = description?.trim().match(/^<\s*\/?\s*([a-z][a-z0-9]*)\b/i)?.[1];
  return firstTag ? descriptionHtmlTags.has(firstTag.toLowerCase()) : false;
}

export function getPlainDescription(description?: string | null): string {
  if (!description) {
    return '';
  }

  if (!isHtmlDescription(description)) {
    return description;
  }

  return sanitizeDescriptionText(description);
}

/** The description as one line of plain text for `viewer`, decided as markup on the text as written. */
export function getViewerDescription(description?: string | null, name?: string): string {
  if (!description) {
    return '';
  }

  if (!isHtmlDescription(description)) {
    return insertUserName(description, name);
  }

  return sanitizeDescriptionText(insertUserName(description, name, { html: true }));
}

interface DescriptionProps {
  as?: 'div' | 'p';
  'aria-label'?: string;
  className?: string;
  description?: string | null;
  id?: string;
  allowMedia?: boolean;
  plainText?: boolean;
  /** Fills `{{user.name}}` in the text. Omit to show the text as written. */
  viewer?: { name?: string };
}

export default function Description({
  as: Element = 'div',
  className,
  description,
  id,
  allowMedia = false,
  plainText = false,
  viewer,
  'aria-label': ariaLabel,
}: DescriptionProps): ReactElement | null {
  /* Decided on the text as configured, so a user's name can never turn plain text into markup. */
  const isHtml = isHtmlDescription(description);
  const hasViewer = viewer != null;
  const viewerName = viewer?.name;
  const content = useMemo(() => {
    const written = description ?? '';
    const text = hasViewer ? insertUserName(written, viewerName, { html: isHtml }) : written;
    if (!isHtml) {
      return text;
    }

    if (plainText) {
      return getPlainDescription(text);
    }

    return allowMedia ? sanitizeMediaDescription(text) : sanitizeDescription(text);
  }, [allowMedia, description, hasViewer, isHtml, plainText, viewerName]);

  if (!description) {
    return null;
  }

  if (plainText || !isHtml) {
    return (
      <Element id={id} className={className} aria-label={ariaLabel}>
        {content}
      </Element>
    );
  }

  return (
    <Element
      id={id}
      className={className}
      aria-label={ariaLabel}
      dangerouslySetInnerHTML={{ __html: content }}
    />
  );
}
