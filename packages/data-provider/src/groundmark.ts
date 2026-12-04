import { z } from 'zod';
import { PrincipalType } from './accessPermissions';

/**
 * Groundmark agent identities: a DNSSEC-published Ed25519 key that Actions sign outbound requests
 * with (RFC 9421, draft-noss-jeftovic-groundmark-core). The section is operator-only: it decides
 * which key signs, for which agents and users, and where signatures may be sent.
 */

const label = '[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?';
const fqdnPattern = new RegExp(`^(?=.{1,253}$)${label}(\\.${label})+$`);

/** A lowercase FQDN; a trailing root dot is dropped. */
const fqdn = z
  .string()
  .trim()
  .toLowerCase()
  .transform((value) => value.replace(/\.$/, ''))
  .pipe(z.string().regex(fqdnPattern, { message: 'must be a fully qualified domain name' }));

/** A MongoDB ObjectId in hex, the form user and group `_id`s take. */
const objectIdPattern = /^[a-f0-9]{24}$/i;

/** Users, groups and roles that may make an identity sign. `public` is refused: an identity anyone
 * can use would turn every shared agent into a way into the linked supplier account. */
export const groundmarkPrincipalSchema = z
  .object({
    type: z.enum([PrincipalType.USER, PrincipalType.GROUP, PrincipalType.ROLE]),
    /** User `_id`, group `_id` (Entra-synced groups included), or role name: the ids
     * `getUserPrincipals` reports. Emails and group names are not stable or unique, so they are
     * not accepted as identifiers. */
    id: z.string().trim().min(1).max(256),
  })
  .strict()
  .refine(({ type, id }) => type === PrincipalType.ROLE || objectIdPattern.test(id), {
    message: 'user and group entries take the 24-character _id, not an email or name',
    path: ['id'],
  });

export const groundmarkMethods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

/** A path segment as it appears in a URL, or a `{name}` template parameter. `.` and `..` are
 * refused: URLs are normalized before they are matched, so they could never match. */
const segment = "(?:[A-Za-z0-9_~!$&'()*+,;=:@-]|\\.|%[0-9A-Fa-f]{2})+";
const parameter = '\\{[A-Za-z_][A-Za-z0-9_.-]*\\}';
const pathPattern = new RegExp(`^(?:/(?:${parameter}|${segment}))*/?$`);

const operationPath = z
  .string()
  .min(1)
  .max(1024)
  .regex(pathPattern, { message: 'must be a URL path such as /orders/{id}, without a query' })
  .refine((path) => path.split('/').every((part) => part !== '.' && part !== '..'), {
    message: 'must not contain . or .. segments',
  });

/**
 * One request an identity may sign: an HTTP method and the full URL path, where `{name}` matches
 * exactly one path segment. This binds the operator's restriction to what is actually sent, not to
 * an `operationId` that anyone who can edit the Action spec could rename. Written either as
 * `"GET /orders/{id}"` or as `{ method, path }`.
 */
export const groundmarkOperationSchema = z.union([
  z
    .string()
    .trim()
    .transform((value, ctx) => {
      const match = /^([A-Za-z]+)\s+(\S+)$/.exec(value);
      const method = match?.[1].toUpperCase();
      if (!match || !groundmarkMethods.includes(method as (typeof groundmarkMethods)[number])) {
        ctx.addIssue({
          code: 'custom',
          message: `must be "METHOD /path" with METHOD one of ${groundmarkMethods.join(', ')}`,
        });
        return z.NEVER;
      }
      const path = operationPath.safeParse(match[2]);
      if (!path.success) {
        path.error.issues.forEach((issue) =>
          ctx.addIssue({ code: 'custom', message: issue.message }),
        );
        return z.NEVER;
      }
      return { method: method as (typeof groundmarkMethods)[number], path: path.data };
    }),
  z
    .object({
      method: z.string().trim().toUpperCase().pipe(z.enum(groundmarkMethods)),
      path: operationPath,
    })
    .strict(),
]);

/** A supplier the identity may sign for, matched against the Action's host name (no port). */
export const groundmarkAudienceSchema = z
  .object({
    domain: fqdn,
    /** Requests that may be signed; every request to the domain when absent. */
    operations: z.array(groundmarkOperationSchema).min(1).optional(),
  })
  .strict();

export const groundmarkIdentitySchema = z
  .object({
    /** Stable name for logs and the agent builder. */
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, {
      message: 'must be 1-64 lowercase letters, digits, "-" or "_"',
    }),
    /** Agent domain whose `_agentid` TXT record publishes the public key. */
    domain: fqdn,
    /** Key id published as `kid=`; required by the draft once the RRset holds more than one key. */
    kid: z
      .string()
      .regex(/^[A-Za-z0-9._-]{1,64}$/)
      .optional(),
    /** Name of the environment variable holding the PKCS#8 PEM private key. The key itself never
     * appears in librechat.yaml, so config reads and admin config views cannot expose it. */
    keyEnv: z
      .string()
      .regex(/^[A-Z_][A-Z0-9_]*$/, { message: 'must be an environment variable name' })
      .optional(),
    /** Path to a file holding the PKCS#8 PEM private key. */
    keyFile: z
      .string()
      .trim()
      .min(1)
      .refine((value) => !value.includes('-----BEGIN'), {
        message: 'must be a path, not the key itself',
      })
      .optional(),
    /** Saved agents (`agent_…` ids) that may sign with this identity. */
    agents: z
      .array(
        z
          .string()
          .regex(/^agent_[A-Za-z0-9_-]+$/, { message: 'must be a saved agent id' })
          .refine((value) => !value.includes('____'), { message: 'must be a saved agent id' }),
      )
      .min(1),
    allow: z.array(groundmarkPrincipalSchema).min(1),
    audiences: z.array(groundmarkAudienceSchema).min(1),
  })
  .strict()
  .refine((identity) => (identity.keyEnv == null) !== (identity.keyFile == null), {
    message: 'set exactly one of keyEnv or keyFile',
    path: ['keyEnv'],
  })
  .superRefine((identity, ctx) => {
    /** One entry per supplier: with two, which one applied would depend on their order. */
    const seen = new Set<string>();
    identity.audiences.forEach((audience, index) => {
      if (seen.has(audience.domain)) {
        ctx.addIssue({
          code: 'custom',
          message: `${audience.domain} is listed twice; put all its operations in one entry`,
          path: ['audiences', index, 'domain'],
        });
      }
      seen.add(audience.domain);
    });
  });

export const groundmarkConfigSchema = z
  .object({
    identities: z.array(groundmarkIdentitySchema).default([]),
  })
  .strict()
  .superRefine(({ identities }, ctx) => {
    const ids = new Set<string>();
    const perDomain = new Map<string, number>();
    for (const identity of identities) {
      perDomain.set(identity.domain, (perDomain.get(identity.domain) ?? 0) + 1);
    }
    const keys = new Set<string>();
    identities.forEach((identity, index) => {
      if (ids.has(identity.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `duplicate identity id "${identity.id}"`,
          path: ['identities', index, 'id'],
        });
      }
      ids.add(identity.id);
      /** The draft selects a key by `keyid` alone, and once a domain publishes more than one
       * `_agentid` record every record needs a distinct `kid`. */
      if ((perDomain.get(identity.domain) ?? 0) > 1 && identity.kid == null) {
        ctx.addIssue({
          code: 'custom',
          message: `${identity.domain} has more than one identity, so each needs a kid`,
          path: ['identities', index, 'kid'],
        });
        return;
      }
      const key = `${identity.domain}#${identity.kid ?? ''}`;
      if (keys.has(key)) {
        ctx.addIssue({
          code: 'custom',
          message: `another identity already uses kid ${identity.kid} at ${identity.domain}`,
          path: ['identities', index, 'kid'],
        });
      }
      keys.add(key);
    });
  });

export type TGroundmarkPrincipal = z.infer<typeof groundmarkPrincipalSchema>;
export type TGroundmarkOperation = z.infer<typeof groundmarkOperationSchema>;
export type TGroundmarkAudience = z.infer<typeof groundmarkAudienceSchema>;
export type TGroundmarkIdentity = z.infer<typeof groundmarkIdentitySchema>;
export type TGroundmarkConfig = z.infer<typeof groundmarkConfigSchema>;

/** What the agent builder may see of an identity bound to the agent: no key material, and not the
 * allow-list, which names users. */
export type TGroundmarkIdentitySummary = {
  id: string;
  domain: string;
  kid?: string;
  /** The `keyid` signatures carry: the domain, or `domain#kid`. */
  keyid: string;
  /** RFC 7638 thumbprint of the configured key, which suppliers record on account links; `null`
   * when the key cannot be loaded. */
  thumbprint: string | null;
  audiences: { domain: string; operations?: string[] }[];
};

export type TAgentGroundmarkResponse = { identities: TGroundmarkIdentitySummary[] };
