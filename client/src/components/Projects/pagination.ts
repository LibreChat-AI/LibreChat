export function pageFailures(
  previous: ReadonlySet<string>,
  key: string,
  failed: boolean,
): ReadonlySet<string> {
  if (failed === previous.has(key)) {
    return previous;
  }
  const next = new Set(previous);
  if (failed) {
    next.add(key);
  } else {
    next.delete(key);
  }
  return next;
}
