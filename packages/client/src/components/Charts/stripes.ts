/** Paint in the series text color. An inset edge takes no space at zero. */
const stripes =
  'bg-current/[0.11] bg-[repeating-linear-gradient(135deg,color-mix(in_srgb,currentColor_39%,transparent)_0_1px,transparent_1px_4px)]';

export const stripedBar: string = `${stripes} shadow-[inset_-2px_0_currentColor] rtl:shadow-[inset_2px_0_currentColor]`;
export const stripedColumn: string = `${stripes} shadow-[inset_0_2px_currentColor]`;
