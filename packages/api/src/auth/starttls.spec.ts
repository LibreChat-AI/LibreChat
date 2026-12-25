import net from 'node:net';
import tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import { createTestIdentity, SERVER_AUTH } from '~/files/credentials/certificate.helper';
import { addLdapUpgrade } from './starttls';

/** Dependencies of `passport-ldapauth`, which `api` declares. */
const ldap = jest.requireActual('ldapjs');
const LdapAuth = jest.requireActual('ldapauth-fork');

const SERVICE = 'service-password';
const PERSON = 'ann-password';
const START_TLS = '1.3.6.1.4.1.1466.20037';
const identity = createTestIdentity(-1, 90, { usage: SERVER_AUTH, host: 'localhost' });

/** How the directory treats a StartTLS request. */
type Behavior = 'accept' | 'refuse' | 'ignore' | 'hang up' | 'accept, then hang up';
type Next = (error?: Error) => void;
type Listener = { listen: typeof net.Server.prototype.listen; address(): unknown };

const listen = (server: Listener) =>
  new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });

/** An LDAP extended response: 0 accepts the upgrade, 2 refuses it. */
const answer = (id: number, code: number) =>
  Buffer.from([0x30, 0x0c, 0x02, 0x01, id, 0x78, 0x07, 0x0a, 0x01, code, 0x04, 0x00, 0x04, 0x00]);

/** Signs in through a front that speaks StartTLS and keeps every byte sent before the upgrade. */
async function signIn({
  behavior = 'accept' as Behavior,
  password = PERSON,
  options = { upgrade: true } as object,
}) {
  const directory = ldap.createServer();
  directory.bind('', (req: { credentials: string }, res: { end(): void }, next: Next) => {
    if (![SERVICE, PERSON].includes(req.credentials)) {
      return next(new ldap.InvalidCredentialsError());
    }
    res.end();
    return next();
  });
  directory.search(
    'dc=example',
    (_req: unknown, res: { send(entry: object): void; end(): void }, next: Next) => {
      res.send({ dn: 'uid=ann,dc=example', attributes: { uid: 'ann', mail: 'ann@example.com' } });
      res.end();
      return next();
    },
  );
  const upstreamPort = await listen(directory);

  let clear = '';
  const sockets = new Set<net.Socket>();
  const front = net.createServer((socket) => {
    const upstream = net.connect(upstreamPort, '127.0.0.1');
    [socket, upstream].forEach((side) => sockets.add(side.on('error', () => {})));
    const read = (data: Buffer) => {
      const text = data.toString('latin1');
      clear += text;
      if (!text.includes(START_TLS)) {
        upstream.write(data);
        return;
      }
      if (behavior === 'ignore') {
        return;
      }
      if (behavior === 'hang up') {
        socket.destroy();
        return;
      }
      if (behavior === 'refuse') {
        socket.write(answer(data[4], 2));
        return;
      }
      socket.off('data', read);
      upstream.off('data', reply);
      socket.write(answer(data[4], 0));
      const secure = new tls.TLSSocket(socket, {
        isServer: true,
        key: identity.key,
        cert: identity.chain,
      });
      secure.on('error', () => {});
      if (behavior === 'accept, then hang up') {
        secure.once('secure', () => socket.destroy());
        return;
      }
      secure.pipe(upstream).pipe(secure);
    };
    const reply = (data: Buffer) => socket.write(data);
    socket.on('data', read);
    upstream.on('data', reply);
  });
  const port = await listen(front);

  const session = new LdapAuth({
    url: `ldap://localhost:${port}`,
    bindDN: 'cn=service,dc=example',
    bindCredentials: SERVICE,
    searchBase: 'dc=example',
    searchFilter: '(uid={{username}})',
    tlsOptions: { ca: [identity.chain] },
    ...options,
  });
  const outcomes: { uid?: string; error?: unknown }[] = [];
  session.on('error', (error: unknown) => outcomes.push({ error }));
  await new Promise<void>((resolve) => {
    session.authenticate('ann', password, (error: unknown, user?: { uid: string }) => {
      outcomes.push(error ? { error } : { uid: user?.uid });
      resolve();
    });
  });
  /** Time for anything the library would still send or report after the outcome. */
  await new Promise((resolve) => setTimeout(resolve, 200));
  session.close(() => {});
  sockets.forEach((socket) => socket.destroy());
  await Promise.all([
    new Promise((resolve) => front.close(resolve)),
    new Promise((resolve) => directory.close(resolve)),
  ]);
  return {
    outcomes,
    upgraded: clear.includes(START_TLS),
    early: [SERVICE, PERSON].filter((secret) => clear.includes(secret)),
  };
}

describe('addLdapUpgrade', () => {
  beforeAll(() => {
    addLdapUpgrade(LdapAuth);
    addLdapUpgrade(LdapAuth);
  });

  it('sends the sign-in only once the connection is encrypted', async () => {
    expect(await signIn({})).toEqual({ outcomes: [{ uid: 'ann' }], upgraded: true, early: [] });
  });

  it('reports a wrong password as one', async () => {
    const { outcomes, early } = await signIn({ password: 'wrong' });
    expect(outcomes).toEqual([
      { error: expect.objectContaining({ name: 'InvalidCredentialsError' }) },
    ]);
    expect(early).toEqual([]);
  });

  it.each<[Behavior, string]>([
    ['refuse', 'Protocol Error'],
    ['hang up', 'client error during setup'],
    ['ignore', 'StartTLS was not ready after 300 ms'],
  ])('ends the sign-in once when the directory answers with: %s', async (behavior, reason) => {
    const options = { upgrade: true, upgradeTimeout: 300 };
    const { outcomes, early } = await signIn({ behavior, options });
    expect(outcomes).toEqual([
      { error: new Error(`LDAP connection could not be encrypted: ${reason}`) },
    ]);
    expect(early).toEqual([]);
  });

  it('ends the sign-in once when the directory hangs up after the upgrade', async () => {
    const { outcomes, early } = await signIn({ behavior: 'accept, then hang up' });
    expect(outcomes).toEqual([{ error: expect.any(Error) }]);
    expect(early).toEqual([]);
  });

  it('signs in without StartTLS when the option is off', async () => {
    const { outcomes, upgraded } = await signIn({ options: {} });
    expect({ outcomes, upgraded }).toEqual({ outcomes: [{ uid: 'ann' }], upgraded: false });
  });
});
