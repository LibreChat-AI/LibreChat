/**
 * The classes that size a message row's column. `nav-full` and `nav-lanes` mark the two kinds that
 * reach the navigation rail at list widths where the default column does not: `NAV_CLEARANCE`
 * (`components/parts/rows.ts`) keys its thresholds off them, each one the column's cap plus 9rem,
 * so a cap changed here moves its threshold there.
 */
export function getMessageRowWidthClass({
  fullWidth = false,
  hasParallelContent = false,
}: {
  fullWidth?: boolean;
  hasParallelContent?: boolean;
} = {}): string {
  if (fullWidth) return 'nav-full w-full max-w-full sm:px-2';
  if (hasParallelContent) return 'nav-lanes w-full sm:px-2 md:max-w-[58rem] xl:max-w-[70rem]';
  return 'w-full sm:px-2 md:max-w-3xl xl:max-w-4xl';
}
