/** The items under the instant each one belongs to. */
export function bucket<T>(items: T[], instant: (item: T) => number): Map<number, T[]> {
  const buckets = new Map<number, T[]>();
  for (const item of items) {
    const time = instant(item);
    const group = buckets.get(time);
    if (group) group.push(item);
    else buckets.set(time, [item]);
  }
  return buckets;
}
