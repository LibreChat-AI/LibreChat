import type { ConnectionOptions } from 'node:tls';

type Done = (error?: Error | null) => void;
type SignedIn = (error: unknown, user?: unknown) => void;

interface Connection {
  starttls(options: ConnectionOptions, controls: undefined, done: Done): void;
}

interface Client {
  on(event: 'setup', listener: (connection: Connection, next: Done) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  removeAllListeners(event: 'error'): unknown;
  destroy(): void;
}

interface Session {
  opts: { tlsOptions?: ConnectionOptions; upgrade?: boolean; upgradeTimeout?: number };
  _adminClient: Client;
  _userClient: Client;
}

type Authenticate = (this: Session, username: string, password: string, done: SignedIn) => void;

/** Long enough for a slow directory, short enough to answer before a reverse proxy gives up. */
const UPGRADE_TIMEOUT_MS = 30_000;

const patched = new WeakSet<object>();

/**
 * Adds a StartTLS option, `upgrade`, to `ldapauth-fork`: the sign-in starts once the connection is
 * encrypted, and ends with an error when the upgrade is refused, breaks off or takes longer than
 * `upgradeTimeout`. The library's own `starttls` option does not wait for the upgrade, so it must
 * stay unset. `ldapjs` holds every queued request while its `setup` listeners run. Like
 * `passport-ldapauth`, create a session per sign-in and call `authenticate` on it right away,
 * because the listeners have to be in place before the clients connect.
 */
export function addLdapUpgrade(ldapAuth: { prototype: object }): void {
  const prototype = ldapAuth.prototype as { authenticate: Authenticate };
  if (patched.has(prototype)) {
    return;
  }
  patched.add(prototype);
  const { authenticate } = prototype;

  prototype.authenticate = function (username, password, done) {
    if (!this.opts.upgrade) {
      return authenticate.call(this, username, password, done);
    }
    const { tlsOptions, upgradeTimeout = UPGRADE_TIMEOUT_MS } = this.opts;
    const clients = [this._adminClient, this._userClient];
    const pending = new Set(clients);
    let failure: Error | undefined;
    let ended = false;

    const end: SignedIn = (error, user) => {
      if (ended) {
        return;
      }
      ended = true;
      clearTimeout(timer);
      pending.forEach((client) => client.destroy());
      done(failure ?? error, user);
    };
    /** `ldapjs` drops the queued requests of a connection that breaks off during `setup`. */
    const fail = (error: Error) => {
      if (ended) {
        return;
      }
      failure ??= error;
      clients.forEach((client) => client.destroy());
      end(failure);
    };
    const refuse = (error: Error) =>
      fail(new Error(`LDAP connection could not be encrypted: ${error.message}`, { cause: error }));
    const timer = setTimeout(
      () => refuse(new Error(`StartTLS was not ready after ${upgradeTimeout} ms`)),
      upgradeTimeout,
    );

    clients.forEach((client) => {
      client.removeAllListeners('error');
      client.on('error', (error) => (pending.has(client) ? refuse(error) : fail(error)));
      /** Makes a later request on the closed connection fail, which `ldapjs` would queue forever. */
      client.on('close', () => client.destroy());
      client.on('setup', (connection, next) => {
        if (ended) {
          client.destroy();
          return next(new Error('LDAP sign-in already ended'));
        }
        connection.starttls({ ...tlsOptions }, undefined, (error) => {
          if (error) {
            refuse(error);
            return next(error);
          }
          pending.delete(client);
          if (pending.size === 0) {
            clearTimeout(timer);
          }
          next();
        });
      });
    });
    return authenticate.call(this, username, password, end);
  };
}

/**
 * The `ldapauth-fork` server options for the StartTLS setting. `load` has to resolve modules the way
 * `passport-ldapauth` does, so that the copy it uses gets the option.
 */
export function enableLdapUpgrade(
  enabled: boolean,
  load: (id: string) => unknown,
): { upgrade?: boolean } {
  if (!enabled) {
    return {};
  }
  addLdapUpgrade(load('ldapauth-fork') as { prototype: object });
  return { upgrade: true };
}
