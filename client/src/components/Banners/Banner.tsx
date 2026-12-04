import { useEffect, useMemo, useState } from 'react';
import { useAtom } from 'jotai';
import { XIcon } from 'lucide-react';
import { Button, cn } from '@librechat/client';
import {
  CONFIG_HTML_TEXT_TAGS,
  CONFIG_HTML_CLASS_ATTR,
  createConfigHtmlSanitizer,
  createConfigHtmlTextSanitizer,
} from '~/utils/configHtml';
import { useGetBannerQuery } from '~/data-provider';
import { dismissedBannersAtom } from './dismissed';
import { useLocalize } from '~/hooks';

export const Banner = () => {
  const localize = useLocalize();
  const { data: banner } = useGetBannerQuery();
  const [dismissed, setDismissed] = useAtom(dismissedBannersAtom);
  const [dismissedFallback, setDismissedFallback] = useState(false);
  const dismissedIds = Array.isArray(dismissed) ? dismissed : [];

  const sanitize = useMemo(
    () =>
      createConfigHtmlSanitizer({
        allowedTags: CONFIG_HTML_TEXT_TAGS,
        allowedAttr: CONFIG_HTML_CLASS_ATTR,
      }),
    [],
  );

  const extractVisibleText = useMemo(() => createConfigHtmlTextSanitizer(), []);

  useEffect(() => {
    setDismissedFallback(false);
  }, [banner?.bannerId, banner?.message]);

  const { sanitizedMessage, hasVisibleContent } = useMemo(() => {
    if (typeof banner?.message !== 'string' || !banner.message.trim()) {
      return { sanitizedMessage: '', hasVisibleContent: false };
    }
    const clean = sanitize(banner.message);
    return {
      sanitizedMessage: clean,
      hasVisibleContent: extractVisibleText(clean).length > 0,
    };
  }, [banner?.message, extractVisibleText, sanitize]);

  const isDismissed =
    !banner?.persistable &&
    (banner?.bannerId ? dismissedIds.includes(banner.bannerId) : dismissedFallback);

  if (!banner || !hasVisibleContent || isDismissed) {
    return null;
  }

  const onClick = () => {
    if (banner.persistable) {
      return;
    }

    if (banner.bannerId) {
      setDismissed((prev) => {
        const list = Array.isArray(prev) ? prev : [];
        return list.includes(banner.bannerId) ? list : [...list, banner.bannerId];
      });
      return;
    }

    setDismissedFallback(true);
  };

  return (
    <div
      role="region"
      aria-label={localize('com_ui_announcement_banner')}
      data-testid="site-banner"
      className="bg-presentation text-text-primary border-border-light sticky top-0 z-20 flex max-h-[40dvh] shrink-0 items-start gap-2 overflow-y-auto overscroll-contain border-b px-3 py-1 md:relative"
    >
      <div className={cn('min-w-0 flex-1 py-1.5 sm:py-1', !banner.persistable && 'sm:ps-10')}>
        <div
          dir="auto"
          className="[&_a]:text-link [&_a]:focus-visible:ring-text-primary text-start text-sm leading-snug wrap-anywhere whitespace-normal sm:text-center sm:text-base [&_a]:rounded-xs [&_a]:underline [&_a]:underline-offset-2 [&_a]:focus-visible:ring-2 [&_a]:focus-visible:ring-offset-1 [&_a]:focus-visible:outline-hidden"
          dangerouslySetInnerHTML={{ __html: sanitizedMessage }}
        />
      </div>
      {!banner.persistable && (
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label={localize('com_ui_dismiss_banner')}
          className="sticky top-0 size-8 shrink-0"
          onClick={onClick}
        >
          <XIcon className="text-text-primary h-4 w-4" aria-hidden="true" />
        </Button>
      )}
    </div>
  );
};
