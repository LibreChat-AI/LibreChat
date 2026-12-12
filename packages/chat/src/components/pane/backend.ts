// Query keys must serialize without credentials and distinguish even two backends at the same URL.
const backendIds = new WeakMap<object, number>();
let nextBackendId = 0;

export function backendId(backend?: object): number | undefined {
  if (!backend) return;
  const existing = backendIds.get(backend);
  if (existing !== undefined) return existing;
  const id = ++nextBackendId;
  backendIds.set(backend, id);
  return id;
}
