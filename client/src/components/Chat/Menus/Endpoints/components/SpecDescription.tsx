import { useMemo } from 'react';
import { createConfigHtmlSanitizer, CONFIG_HTML_MEDIA_TAGS, CONFIG_HTML_MEDIA_ATTR } from '~/utils';
import { insertUserName } from '~/utils/name';

interface SpecDescriptionProps {
  description?: string;
  /** Fills `{{user.name}}` in the description. */
  viewerName?: string;
}

export default function SpecDescription({ description, viewerName }: SpecDescriptionProps) {
  const sanitize = useMemo(
    () =>
      createConfigHtmlSanitizer({
        allowedTags: CONFIG_HTML_MEDIA_TAGS,
        allowedAttr: CONFIG_HTML_MEDIA_ATTR,
      }),
    [],
  );

  /* Decided on the text as configured, so a user's name can never turn plain text into markup. */
  const isMarkup = description?.trim().startsWith('<') === true;
  const text = insertUserName(description ?? '', viewerName, { html: isMarkup });

  if (!text) {
    return null;
  }

  if (!isMarkup) {
    return <span className="text-xs font-normal break-words">{text}</span>;
  }

  return (
    <span
      className="inline-flex items-center gap-1 text-xs font-normal break-words [&_img]:inline-block [&_img]:h-3.5 [&_img]:w-3.5"
      dangerouslySetInnerHTML={{ __html: sanitize(text) }}
    />
  );
}
