import { JSX } from 'react/jsx-runtime';
import type { SVGProps } from 'react';
import { cn } from '~/utils';

const BADGE_PATH =
  'M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z';
const CHECK_PATH = 'm8.4 12.3 2.5 2.5 4.7-4.7';
/** Exact expanded outline of `CHECK_PATH` (strokeWidth 2.5, round cap/join) so
 *  `fillRule="evenodd"` cuts the check cleanly through `BADGE_PATH`. */
const CHECK_CUTOUT_PATH =
  'M7.516 13.184L10.016 15.684A1.25 1.25 0 0 0 11.784 15.684L16.484 10.984A1.25 1.25 0 0 0 14.716 9.216L10.9 13.032L9.284 11.416A1.25 1.25 0 0 0 7.516 13.184Z';

export interface VerifiedIconProps extends SVGProps<SVGSVGElement> {
  /** Paint the scalloped badge in the inherited text color with the check cut out
   *  so the surface behind it shows through, for monochrome UI such as nav rails. */
  monochrome?: boolean;
}

/** Verified mark for a first-party item: a scalloped badge filled with
 *  `currentColor` (pair it with `text-status-verified`) carrying a check in
 *  `text-on-status`. The badge is painted, never stroked — an outline would
 *  read as a light halo against the card it sits on. */
export default function VerifiedIcon({
  className,
  monochrome = false,
  ...props
}: VerifiedIconProps): JSX.Element {
  const labelled = props['aria-label'] != null || props['aria-labelledby'] != null;
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      height="1em"
      width="1em"
      xmlns="http://www.w3.org/2000/svg"
      role={labelled ? 'img' : undefined}
      aria-hidden={labelled ? undefined : true}
      focusable="false"
      className={cn('h-4 w-4', className)}
      {...props}
    >
      {monochrome ? (
        <path d={`${BADGE_PATH} ${CHECK_CUTOUT_PATH}`} fill="currentColor" fillRule="evenodd" />
      ) : (
        <>
          <path d={BADGE_PATH} fill="currentColor" />
          <path
            d={CHECK_PATH}
            className="stroke-text-on-status"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      )}
    </svg>
  );
}
