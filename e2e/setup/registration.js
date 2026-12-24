/** CommonJS so that `record.js`, which plain Node runs, can share it with the TypeScript setup. */

/**
 * Submits the filled registration form and throws the server's own answer when it refuses.
 * An email already in use is answered like a new one, so a refusal never means that the
 * account exists: callers must not sign in, clean up or register again because of it.
 */
async function sendRegistration(page, timeout) {
  const [response] = await Promise.all([
    page.waitForResponse(
      (candidate) =>
        candidate.request().method() === 'POST' &&
        new URL(candidate.url()).pathname.endsWith('/api/auth/register'),
      { timeout },
    ),
    page.getByLabel('Submit registration').click({ timeout }),
  ]);
  if (!response.ok()) {
    throw new Error(`Registration failed with ${response.status()}: ${await response.text()}`);
  }
}

module.exports = { sendRegistration };
