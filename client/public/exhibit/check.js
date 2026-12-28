/**
 * Runs on the artifact origin in two hidden frames of LibreChat, before live data is shown. Both ask
 * LibreChat for a page that does not exist, where any answer counts. One of them was sent with the
 * header that is to keep a live page from reaching other servers, so only that one must fail.
 */
(() => {
  const hosts = document.currentScript.dataset.hosts.split(' ');
  addEventListener('message', async ({ source, origin, data, ports }) => {
    if (source !== parent || !hosts.includes(origin) || data?.method !== 'exhibit/check') {
      return;
    }
    const reach = () =>
      fetch(`${origin}/exhibit/check`, {
        mode: 'no-cors',
        cache: 'no-store',
        credentials: 'omit',
      }).then(
        () => true,
        () => false,
      );
    /** Twice, as one request can also fail by chance, which would look like the header at work. */
    ports[0]?.postMessage({ isReached: (await reach()) || (await reach()) });
  });
  parent.postMessage({ method: 'exhibit/hello' }, '*');
})();
