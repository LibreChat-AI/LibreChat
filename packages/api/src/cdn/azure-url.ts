export function stripAzureBlobURL(value: string): string {
  const url = new URL(value);
  url.search = '';
  url.hash = '';
  return url.href;
}

export function stripAzureAvatarURL(value: string): string {
  const url = new URL(value);
  const flags = [...value.matchAll(/[?&]manual=(true|false)(?=[&#]|$)/g)];
  const manual = flags[flags.length - 1]?.[1];
  url.search = '';
  url.hash = '';
  if (manual !== undefined) {
    url.searchParams.set('manual', manual);
  }
  return url.href;
}
