/** From a built checkout with Playwright Chromium installed: node e2e/agent-headers/run.cjs */
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createLifecycle } = require('../byom/lifecycle.mjs');
const { startFixture } = require('./fixture.cjs');
const { model, provider, reply, fields } = require('./provider.cjs');

async function assertReply(response, protocol, stream) {
  const wire = await response.text();
  if (stream) {
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const events = wire
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => l.slice(6))
      .filter((l) => l !== '[DONE]')
      .map((l) => JSON.parse(l));
    if (protocol === 'responses') {
      assert.ok(
        events.some((e) => e.type === 'response.completed' && e.response.status === 'completed'),
      );
      assert.equal(
        events
          .filter((e) => e.type === 'response.output_text.delta')
          .map((e) => e.delta)
          .join(''),
        reply,
      );
    } else {
      assert.ok(wire.includes('data: [DONE]'));
      assert.equal(events.map((e) => e.choices?.[0]?.delta?.content ?? '').join(''), reply);
    }
  } else {
    assert.match(response.headers.get('content-type'), /application\/json/);
    const result = JSON.parse(wire);
    if (protocol === 'responses') {
      assert.equal(result.status, 'completed');
      assert.equal(
        result.output
          .flatMap((o) => o.content ?? [])
          .map((c) => c.text ?? '')
          .join(''),
        reply,
      );
    } else assert.equal(result.choices[0].message.content, reply);
  }
}
async function main() {
  const lifecycle = createLifecycle();
  const signals = ['SIGTERM', 'SIGINT'];
  const interrupt = () => void lifecycle.stop().finally(() => process.exit(130));
  for (const signal of signals) process.once(signal, interrupt);
  try {
    const { appURL, received, browser, client, getLogs } = await startFixture(lifecycle);
    for (const enriched of [true, false]) {
      const tag = randomUUID().slice(0, 8);
      const tenant = enriched ? 't-' + tag : undefined;

      const post = (endpoint, data, token, userAgent) =>
        fetch(appURL + endpoint, {
          method: 'POST',
          signal: AbortSignal.timeout(45_000),
          headers: {
            'Content-Type': 'application/json',
            ...(userAgent && { 'User-Agent': userAgent }),
            ...(tenant && { 'X-Tenant-ID': tenant }),
            ...(token && { Authorization: 'Bearer ' + token }),
            ...(data.user && { 'x-principal-email': data.user }),
          },
          body: JSON.stringify(data),
        });

      if (tenant) {
        // A new tenant seeds its own roles. Give it the same Remote Agents policy as the fixture site.
        const roles = client.db().collection('roles');
        for (const role of await roles
          .find({ tenantId: null }, { projection: { _id: 0, name: 1, permissions: 1 } })
          .toArray()) {
          await roles.insertOne({ ...role, tenantId: tenant });
        }
      }
      const email = `header-${tag}@example.test`;
      const password = 'Fixture!' + randomUUID();
      const name = `Header ${tag}`;
      const username = 'u' + tag;
      assert.equal(
        (
          await post('/api/auth/register', {
            name,
            email,
            username,
            password,
            confirm_password: password,
          })
        ).status,
        200,
      );
      const extras = {};
      if (enriched) {
        for (const f of [
          'idOnTheSource',
          'googleId',
          'facebookId',
          'openidId',
          'samlId',
          'ldapId',
          'githubId',
          'discordId',
          'appleId',
        ])
          extras[f] = f + '-' + tag;
        Object.assign(extras, {
          termsAccepted: true,
          termsAcceptedAt: new Date('2025-01-02T12:00:00Z'),
        });
      }
      const users = client.db().collection('users');
      const user = await users.findOneAndUpdate(
        { email },
        { $set: { emailVerified: true, ...extras } },
        { returnDocument: 'after' },
      );
      assert.ok(user);
      const principal = { ...user, id: user._id, tenant_id: user.tenantId };
      const expected = Object.fromEntries(
        fields.map((field) => [field, `pre-${principal[field] ?? ''}-post`]),
      );
      assert.equal(user.tenantId, tenant, 'authenticated account tenant');
      const context = await browser.newContext({
        baseURL: appURL,
        extraHTTPHeaders: tenant ? { 'X-Tenant-ID': tenant } : {},
      });
      context.setDefaultTimeout(30_000);
      const page = await context.newPage();
      await page.goto('/login');
      await page.getByLabel('Email').fill(email);
      await page.getByLabel('Password').fill(password);
      const loggedIn = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/auth/login');
      await page.getByTestId('login-button').click();
      const login = await loggedIn;
      assert.equal(login.status(), 200);
      const { token } = await login.json();
      await page.waitForURL(/\/c\/new/);
      const userAgent = await page.evaluate(() => navigator.userAgent);
      const create = await post(
        '/api/agents',
        { name: 'Header fixture agent', provider, model, model_parameters: {}, tools: [] },
        token,
        userAgent,
      );
      assert.equal(create.status, 201, 'create agent');
      const { id: agentId } = await create.json();
      const minted = await post('/api/api-keys', { name: 'header fixture' }, token, userAgent);
      assert.equal(minted.status, 201, 'create API key');
      const { key } = await minted.json();
      const forgery = `spoof-${tag}@example.test`;
      const sensitive = [
        email,
        password,
        key,
        token,
        name,
        username,
        forgery,
        ...Object.values(extras).filter((v) => typeof v === 'string'),
      ];
      const verify = (label, before, offset) => {
        assert.equal(received.length, before + 1, label + ' provider calls');
        for (const f of fields) assert.equal(received[before][f], expected[f], label + ' ' + f);
        const emitted = getLogs().slice(offset);
        assert.ok(emitted.length > 0, label + ' logs available');
        for (const marker of sensitive)
          assert.ok(!emitted.includes(marker), label + ' sensitive marker in server logs');
        console.log(
          JSON.stringify({
            profile: enriched ? 'populated' : 'local',
            path: label,
            matchedHeaders: fields.length,
            httpStatus: 200,
            providerCalls: 1,
            emptyPlaceholders: fields.filter((f) => expected[f] === 'pre--post'),
            logBytes: Buffer.byteLength(emitted),
            logCanariesAbsent: true,
          }),
        );
      };
      await page.goto('/c/new?agent_id=' + encodeURIComponent(agentId));
      const box = page.getByRole('textbox', { name: 'Message input' });
      await box.fill('Read my header fixture');
      const profileStart = getLogs().length;
      let offset = profileStart,
        before = received.length;
      const chat = page.waitForResponse(
        (r) =>
          new URL(r.url()).pathname === '/api/agents/chat/agents' &&
          r.request().method() === 'POST',
      );
      await box.press('Enter');
      assert.equal((await chat).status(), 200, 'native chat accepted');
      await page.getByText(reply, { exact: true }).first().waitFor();
      verify('browser', before, offset);
      for (const protocol of ['chat/completions', 'responses']) {
        const route = '/api/agents/v1/' + protocol;
        const data = {
          model: agentId,
          user: forgery,
          ...(protocol === 'responses'
            ? { input: 'Read my header fixture', store: false }
            : { messages: [{ role: 'user', content: 'Read my header fixture' }] }),
        };
        before = received.length;
        const denied = await post(route, data, 'invalid-key');
        assert.equal(denied.status, 401);
        assert.equal(received.length, before);
        console.log(
          JSON.stringify({
            profile: enriched ? 'populated' : 'local',
            path: protocol,
            status: 401,
            providerCalls: 0,
          }),
        );
        for (const stream of [false, true]) {
          offset = getLogs().length;
          before = received.length;
          const response = await post(route, { ...data, stream }, key);
          assert.equal(response.status, 200, protocol + ' status');
          await assertReply(response, protocol, stream);
          verify(protocol + (stream ? ' SSE' : ' JSON'), before, offset);
        }
      }
      const profileLogs = getLogs().slice(profileStart);
      for (const marker of sensitive)
        assert.ok(!profileLogs.includes(marker), 'profile log canary');
      await context.close();
    }
  } finally {
    await lifecycle.stop();
    for (const signal of signals) process.removeListener(signal, interrupt);
  }
}
main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
