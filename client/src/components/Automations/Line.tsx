import { Fragment } from 'react';
import type { ActivityRow } from './activityRows';
import { OverflowTooltip } from '~/components/ui';

const SEPARATOR = '\u00a0·\u00a0';
const RING = 'focus-visible:ring-text-primary rounded-xs focus-visible:ring-2';

/**
 * What an activity row is about, below its name: what it links to, who and what took part, and
 * why it ended as it did. Names keep their own direction; the rest follows the interface.
 * A phone has no tooltip, so there the names and the reason wrap instead of being cut, and the
 * time follows the names; beside a link it follows that, and the names move down to the reason.
 */
export default function Line({
  item,
  time,
  phone,
}: {
  item: ActivityRow;
  time?: string;
  phone: boolean;
}) {
  const { url, linkLabel, detail, extraNote } = item;
  const linked = url != null && linkLabel != null;
  const link = linked && (
    <OverflowTooltip
      description={linkLabel}
      side="top"
      focusOutline="hidden"
      render={
        <a
          dir="auto"
          href={url}
          target="_blank"
          rel="noreferrer"
          className={`text-text-primary truncate underline underline-offset-2 ${RING} ${
            phone ? 'min-w-0' : 'max-w-[60%] shrink-0'
          }`}
        >
          {linkLabel}
        </a>
      }
    />
  );

  if (phone) {
    const below = [linked ? detail : '', extraNote].filter(Boolean);
    return (
      <span className="text-text-secondary flex flex-col text-xs">
        {linked ? (
          <span className="flex min-w-0">
            {link}
            {time != null && <span className="shrink-0">{SEPARATOR + time}</span>}
          </span>
        ) : (
          <span className="wrap-break-word whitespace-normal">
            <bdi>{detail}</bdi>
            {detail !== '' && time != null && ' · '}
            {time != null && <span className="whitespace-nowrap">{time}</span>}
          </span>
        )}
        {below.length > 0 && (
          <span className="wrap-break-word whitespace-normal">
            {below.map((part, index) => (
              <Fragment key={part}>
                {index > 0 && ' · '}
                <bdi>{part}</bdi>
              </Fragment>
            ))}
          </span>
        )}
      </span>
    );
  }

  const text = [detail, extraNote].filter(Boolean).join(' · ');
  return (
    <span className="text-text-secondary flex min-w-0 text-xs">
      {link}
      {linked && text !== '' && <span className="shrink-0">{SEPARATOR}</span>}
      {text !== '' && (
        <OverflowTooltip
          description={text}
          side="top"
          focusOutline="hidden"
          focusableWhenOverflowing
          render={
            <span className={`min-w-0 truncate ${RING}`}>
              <bdi>{detail}</bdi>
              {detail !== '' && extraNote != null && ' · '}
              {extraNote}
            </span>
          }
        />
      )}
    </span>
  );
}
