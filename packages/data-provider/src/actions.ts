import { z } from 'zod';
import _axios from 'axios';
import { load } from 'js-yaml';
import type { OpenAPIV3 } from 'openapi-types';
import type { ActionMetadata, ActionMetadataRuntime } from './types/agents';
import type { FunctionTool, Schema, Reference } from './types/tools';
import { AuthTypeEnum, AuthorizationTypeEnum } from './types/agents';
import { Tools } from './types/tools';

export type ParametersSchema = {
  type: string;
  properties: Record<string, Reference | Schema>;
  required: string[];
  additionalProperties?: OpenAPIV3.SchemaObject['additionalProperties'];
};

export type OpenAPISchema = OpenAPIV3.SchemaObject &
  ParametersSchema & {
    items?: OpenAPIV3.ReferenceObject | OpenAPIV3.SchemaObject;
  };

export type ApiKeyCredentials = {
  api_key: string;
  custom_auth_header?: string;
  authorization_type?: AuthorizationTypeEnum;
};

export type OAuthCredentials = {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  scope: string;
};

export type Credentials = ApiKeyCredentials | OAuthCredentials;

type MediaTypeObject =
  | undefined
  | {
      [media: string]: OpenAPIV3.MediaTypeObject | undefined;
    };

type RequestBodyObject = Omit<OpenAPIV3.RequestBodyObject, 'content'> & {
  content: MediaTypeObject;
};

export function createURL(domain: string, path: string) {
  const cleanDomain = domain.replace(/\/$/, '');
  const cleanPath = path.replace(/^\//, '');
  const fullURL = `${cleanDomain}/${cleanPath}`;
  return new URL(fullURL).toString();
}

type ConvertSchema = (schema: OpenAPISchema) => z.ZodTypeAny | undefined;

const schemaTypeHandlers: Record<
  string,
  (schema: OpenAPISchema, convert: ConvertSchema) => z.ZodTypeAny
> = {
  string: (schema) => {
    if (schema.enum) {
      return z.enum(schema.enum as [string, ...string[]]);
    }

    let stringSchema = z.string();
    if (schema.minLength !== undefined) {
      stringSchema = stringSchema.min(schema.minLength);
    }
    if (schema.maxLength !== undefined) {
      stringSchema = stringSchema.max(schema.maxLength);
    }
    return stringSchema;
  },
  number: (schema) => {
    let numberSchema = z.number();
    if (schema.minimum !== undefined) {
      numberSchema = numberSchema.min(schema.minimum);
    }
    if (schema.maximum !== undefined) {
      numberSchema = numberSchema.max(schema.maximum);
    }
    return numberSchema;
  },
  integer: (schema, convert) => (schemaTypeHandlers.number(schema, convert) as z.ZodNumber).int(),
  boolean: () => z.boolean(),
  array: (schema, convert) => {
    if (schema.items) {
      const zodSchema = convert(schema.items as OpenAPISchema);
      if (zodSchema) {
        return z.array(zodSchema);
      }

      return z.array(z.unknown());
    }
    return z.array(z.unknown());
  },
  object: (schema, convert) => {
    const shape: { [key: string]: z.ZodTypeAny } = {};
    if (schema.properties) {
      Object.entries(schema.properties).forEach(([key, value]) => {
        const zodSchema = convert(value as OpenAPISchema);
        shape[key] = zodSchema || z.unknown();
        if (schema.required && schema.required.includes(key)) {
          shape[key] = shape[key].describe(value.description || '');
        } else {
          shape[key] = shape[key].optional().describe(value.description || '');
        }
      });
    }
    return z.object(shape);
  },
};

function openAPISchemaToZod(
  schema: OpenAPISchema,
  components?: OpenAPIV3.ComponentsObject,
  budget = { remaining: SCHEMA_WORK_LIMIT },
  depth = 0,
  ancestors = new Set<OpenAPIV3.SchemaObject>(),
): z.ZodTypeAny | undefined {
  countSchemaWork(budget, depth);
  if (schema.allOf?.length) {
    const members = conjuncts(schema, components, budget, depth);
    const type = members.find((member) => member.type)?.type;
    const objectConstraints = members.some(
      (member) => member.properties || member.required || member.additionalProperties !== undefined,
    );
    if (
      (type === 'object' || (!type && objectConstraints)) &&
      members.every((member) => !member.type || member.type === 'object')
    ) {
      const object = mergeFields(members, components, budget);
      const fields = openAPISchemaToZod(
        { ...object, type: 'object' } as OpenAPISchema,
        components,
        budget,
        depth + 1,
        ancestors,
      );
      let validator: z.ZodTypeAny =
        fields instanceof z.ZodObject ? fields.passthrough() : z.object({}).passthrough();
      let intersections = 0;
      for (const member of members) {
        const additional = member.additionalProperties;
        if (additional === undefined || additional === true) {
          continue;
        }
        if (++intersections > SCHEMA_DEPTH_LIMIT) {
          throw new Error('OpenAPI intersection exceeds the conversion limit');
        }
        // A dictionary constraint exempts only keys declared by that same conjunct.
        const known = Object.fromEntries(
          Object.keys(member.properties ?? {}).map((key) => [key, z.unknown().optional()]),
        );
        const dictionary = z.object(known);
        if (additional === false) {
          validator = validator.and(dictionary.strict());
        } else {
          const entry = openAPISchemaToZod(
            resolveRef(additional, components) as OpenAPISchema,
            components,
            budget,
            depth + 1,
            ancestors,
          );
          validator = validator.and(dictionary.catchall(entry ?? z.unknown()));
        }
      }
      if (type) {
        return validator;
      }
      // Without an explicit type, object keywords only constrain object instances.
      return z.union([
        validator,
        z.string(),
        z.number(),
        z.boolean(),
        z.null(),
        z.array(z.unknown()),
      ]);
    }
    if (members.length > SCHEMA_DEPTH_LIMIT) {
      throw new Error('OpenAPI intersection exceeds the conversion limit');
    }
    return members.reduce<z.ZodTypeAny>((result, member) => {
      if (ancestors.has(member)) {
        return result;
      }
      ancestors.add(member);
      const validator = openAPISchemaToZod(
        { type, ...member, allOf: undefined } as OpenAPISchema,
        components,
        budget,
        depth + 1,
        ancestors,
      );
      ancestors.delete(member);
      return validator ? result.and(validator) : result;
    }, z.unknown());
  }
  if (schema.type === 'object' && Object.keys(schema.properties || {}).length === 0) {
    return undefined;
  }

  const handler = schemaTypeHandlers[schema.type as string] || (() => z.unknown());
  return handler(schema, (child) =>
    openAPISchemaToZod(child, components, budget, depth + 1, ancestors),
  );
}

/**
 * Class representing a function signature.
 */
export class FunctionSignature {
  name: string;
  description: string;
  parameters: ParametersSchema;
  strict: boolean;

  constructor(name: string, description: string, parameters: ParametersSchema, strict?: boolean) {
    this.name = name;
    this.description = description;
    this.parameters = parameters;
    this.strict = strict ?? false;
  }

  toObjectTool(): FunctionTool {
    const parameters = {
      ...this.parameters,
      additionalProperties: this.strict ? false : this.parameters.additionalProperties,
    };

    return {
      type: Tools.function,
      function: {
        name: this.name,
        description: this.description,
        parameters,
        ...(this.strict ? { strict: this.strict } : {}),
      },
    };
  }
}

type Location = 'query' | 'path' | 'header' | 'body';

class RequestConfig {
  constructor(
    readonly domain: string,
    readonly basePath: string,
    readonly method: string,
    readonly operation: string,
    readonly isConsequential: boolean,
    readonly contentType: string,
    readonly parameterLocations?: Record<string, Location>,
    readonly aliases?: Map<string, string>,
    readonly bodyPolicy?: z.ZodTypeAny,
  ) {}
}

const DEFAULT_ACTION_RESPONSE_BYTES = 8 * 1024 * 1024;

/** Error text for a Groundmark Action on a server that cannot sign it. */
export const GROUNDMARK_SIGNING_UNAVAILABLE =
  'Groundmark request signing is not available on this server';

/** The request a Groundmark Action is about to send, exactly as it will go on the wire. */
export type ActionSignableRequest = {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
  /** Headers whose values came from tool arguments; the signature must cover them. */
  coverHeaders: string[];
  /** Nonce from the server's `Accept-Signature` challenge, on the one retry it allows. */
  nonce?: string;
};

/** Returns the headers to add: `content-digest` when there is a body, and the signature fields. */
export type ActionRequestSigner = (
  request: ActionSignableRequest,
) => Promise<Record<string, string>>;

/** Header names a signer writes, which tool arguments may never set. */
const SIGNATURE_HEADERS = new Set(['signature', 'signature-input', 'content-digest']);

/** Query string for a signed request. Built here rather than by axios so the URL that is signed
 * is the URL that is sent. */
function appendQuery(url: string, query: Record<string, unknown>): string {
  const target = new URL(url);
  const append = (name: string, value: unknown) => {
    if (value === undefined || value === null) {
      return;
    }
    target.searchParams.append(
      name,
      typeof value === 'object' ? JSON.stringify(value) : String(value),
    );
  };
  for (const [name, value] of Object.entries(query)) {
    if (Array.isArray(value)) {
      value.forEach((item) => append(name, item));
    } else {
      append(name, value);
    }
  }
  return target.href;
}

/** Serializes a signed request's body once, so the bytes digested are the bytes sent. */
function serializeBody(
  contentType: string,
  params: Record<string, unknown>,
): { body: string; contentType: string } {
  const type = contentType.split(';')[0].trim().toLowerCase();
  if (type === '' || type === 'application/json' || type.endsWith('+json')) {
    return { body: JSON.stringify(params), contentType: contentType || 'application/json' };
  }
  if (type === 'application/x-www-form-urlencoded') {
    const form = new URLSearchParams();
    for (const [name, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) {
        form.append(name, typeof value === 'object' ? JSON.stringify(value) : String(value));
      }
    }
    return { body: form.toString(), contentType };
  }
  throw new Error(`Groundmark Actions cannot sign a ${type} body`);
}

/** The nonce a 401 response's `Accept-Signature` challenge carries, if any. */
function challengeNonce(header: unknown): string | undefined {
  const value = Array.isArray(header) ? header.join(', ') : header;
  if (typeof value !== 'string') {
    return undefined;
  }
  const match = /;\s*nonce="((?:[^"\\]|\\.)*)"/.exec(value);
  return match ? match[1].replace(/\\(.)/g, '$1') : undefined;
}

/**
 * The abort signal for one action call: `timeout` alone only fires on an idle socket, so a
 * deadline signal caps the whole exchange, combined with the caller's own `signal`.
 */
function requestSignal(
  timeout?: number,
  signal?: AbortSignal,
): { signal?: AbortSignal; timeoutErrorMessage?: string } {
  if (timeout == null) {
    return signal ? { signal } : {};
  }
  /** Same wording as `outboundTimeoutMessage` in `@librechat/api`, which recognizes it. */
  const message = `Exceeded timeouts.actionsMs (${timeout} ms); raise it in librechat.yaml if this upstream is legitimately slow`;
  const deadline = AbortSignal.timeout(timeout);
  return {
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    timeoutErrorMessage: message,
  };
}

class RequestExecutor {
  path: string;
  params?: Record<string, unknown>;
  private authHeaders: Record<string, string> = {};
  private authToken?: string;
  /** Set by `setAuth` for a Groundmark Action: `execute` then sends only through a signer. */
  private signed = false;

  constructor(private config: RequestConfig) {
    this.path = config.basePath;
  }

  setParams(params: Record<string, unknown>) {
    this.params = { ...params } as Record<string, unknown>;
    if (this.config.parameterLocations) {
      //Substituting “Path” Parameters:
      for (const [key, value] of Object.entries(params)) {
        if (this.config.parameterLocations[key] === 'path') {
          const paramPattern = `{${this.config.aliases?.get(key) ?? key}}`;
          if (this.path.includes(paramPattern)) {
            this.path = this.path.replace(paramPattern, encodeURIComponent(String(value)));
            delete this.params[key];
          }
        }
      }
    } else {
      // Fallback: if no locations are defined, perform path substitution for all keys.
      for (const [key, value] of Object.entries(params)) {
        const paramPattern = `{${key}}`;
        if (this.path.includes(paramPattern)) {
          this.path = this.path.replace(paramPattern, encodeURIComponent(String(value)));
          delete this.params[key];
        }
      }
    }
    return this;
  }

  async setAuth(metadata: ActionMetadataRuntime) {
    if (!metadata.auth) {
      return this;
    }

    /** Groundmark carries no stored credential; `execute` signs the finished request instead. */
    if (metadata.auth.type === AuthTypeEnum.Groundmark) {
      this.signed = true;
      return this;
    }

    const {
      type,
      /* API Key */
      authorization_type,
      custom_auth_header,
      /* OAuth */
      authorization_url,
      client_url,
      scope,
      token_exchange_method,
    } = metadata.auth;

    const {
      /* API Key */
      api_key,
      /* OAuth */
      oauth_client_id,
      oauth_client_secret,
      oauth_token_expires_at,
      oauth_access_token = '',
    } = metadata;

    const isApiKey = api_key != null && api_key.length > 0 && type === AuthTypeEnum.ServiceHttp;
    const isOAuth = !!(
      oauth_client_id != null &&
      oauth_client_id &&
      oauth_client_secret != null &&
      oauth_client_secret &&
      type === AuthTypeEnum.OAuth &&
      authorization_url != null &&
      authorization_url &&
      client_url != null &&
      client_url &&
      scope != null &&
      scope &&
      token_exchange_method
    );

    if (isApiKey && authorization_type === AuthorizationTypeEnum.Basic) {
      const basicToken = Buffer.from(api_key).toString('base64');
      this.authHeaders['Authorization'] = `Basic ${basicToken}`;
    } else if (isApiKey && authorization_type === AuthorizationTypeEnum.Bearer) {
      this.authHeaders['Authorization'] = `Bearer ${api_key}`;
    } else if (
      isApiKey &&
      authorization_type === AuthorizationTypeEnum.Custom &&
      custom_auth_header != null &&
      custom_auth_header
    ) {
      this.authHeaders[custom_auth_header] = api_key;
    } else if (isOAuth) {
      // TODO: maybe doing it in a different way later on. but we want that the user needs to folllow the oauth flow.
      // If we do not have a valid token, bail or ask user to sign in
      const now = new Date();

      // 1. Check if token is set
      if (!oauth_access_token) {
        throw new Error('No access token found. Please log in first.');
      }

      // 2. Check if token is expired
      if (oauth_token_expires_at && now >= new Date(oauth_token_expires_at)) {
        // Optionally check refresh_token logic, or just prompt user to re-login
        throw new Error('Access token is expired. Please re-login.');
      }

      // If valid, use it
      this.authToken = oauth_access_token;
      this.authHeaders['Authorization'] = `Bearer ${this.authToken}`;
    }
    return this;
  }

  async execute(options?: {
    httpAgent?: unknown;
    httpsAgent?: unknown;
    /** Milliseconds before the request is abandoned; unset waits indefinitely. */
    timeout?: number;
    maxResponseBytes?: number;
    /** Aborts the request, for example when the run that called the action is stopped. */
    signal?: AbortSignal;
    /** Signs a Groundmark Action; without it such an Action is refused, never sent unsigned. */
    sign?: ActionRequestSigner;
  }) {
    const url = createURL(this.config.domain, this.path);
    const headers: Record<string, string> = Object.assign(Object.create(null), this.authHeaders);
    if (this.config.contentType) {
      headers['Content-Type'] = this.config.contentType;
    }
    const method = this.config.method.toLowerCase();

    /**
     * SECURITY: Disable automatic redirects to prevent SSRF bypass.
     * Attackers could use redirects to access internal services:
     *   1. Set action URL to allowed external domain
     *   2. External domain redirects to internal service (e.g., 127.0.0.1, rag_api)
     *   3. Without this protection, axios would follow the redirect
     *
     * By setting maxRedirects: 0, we prevent this attack vector.
     * The action will receive the redirect response (3xx) instead of following it.
     *
     * SECURITY: When httpAgent/httpsAgent are provided (SSRF-safe agents), they validate
     * the DNS-resolved IP at TCP connect time, preventing TOCTOU DNS rebinding attacks.
     */
    const axios = _axios.create({
      maxRedirects: 0,
      maxContentLength: options?.maxResponseBytes ?? DEFAULT_ACTION_RESPONSE_BYTES,
      validateStatus: (status) => status >= 200 && status < 400,
      ...(options?.httpAgent != null ? { httpAgent: options.httpAgent } : {}),
      ...(options?.httpsAgent != null ? { httpsAgent: options.httpsAgent } : {}),
      ...(options?.timeout != null ? { timeout: options.timeout } : {}),
      ...requestSignal(options?.timeout, options?.signal),
    });

    if (this.signed && !options?.sign) {
      throw new Error(GROUNDMARK_SIGNING_UNAVAILABLE);
    }

    // Initialize separate containers for query and body parameters.
    const queryParams: Record<string, unknown> = Object.create(null);
    const bodyParams: Record<string, unknown> = Object.create(null);
    const headerParams: string[] = [];

    if (this.config.parameterLocations && this.params) {
      for (const key of Object.keys(this.params)) {
        // Determine parameter placement; default to "query" for GET and "body" for others.
        const loc: 'query' | 'path' | 'header' | 'body' =
          this.config.parameterLocations[key] || (method === 'get' ? 'query' : 'body');

        const name = this.config.aliases?.get(key) ?? key;
        const val = this.params[key];
        if (loc === 'query') {
          queryParams[name] = val;
        } else if (loc === 'header') {
          headers[name] = String(val);
          headerParams.push(name);
        } else if (loc === 'body') {
          bodyParams[name] = val;
        }
      }
    } else if (this.params) {
      Object.assign(queryParams, this.params);
      Object.assign(bodyParams, this.params);
    }

    this.config.bodyPolicy?.parse(bodyParams);
    if (this.signed && options?.sign) {
      return this.sendSigned(axios, {
        url,
        method,
        headers,
        queryParams,
        bodyParams,
        headerParams,
        sign: options.sign,
      });
    }
    if (method === 'get') {
      return axios.get(url, { headers, params: queryParams });
    } else if (method === 'post') {
      return axios.post(url, bodyParams, { headers, params: queryParams });
    } else if (method === 'put') {
      return axios.put(url, bodyParams, { headers, params: queryParams });
    } else if (method === 'delete') {
      return axios.delete(url, { headers, data: bodyParams, params: queryParams });
    } else if (method === 'patch') {
      return axios.patch(url, bodyParams, { headers, params: queryParams });
    } else {
      throw new Error(`Unsupported HTTP method: ${method}`);
    }
  }

  /**
   * Sends a Groundmark Action: the URL and body are serialized here, signed as they are, and sent
   * unchanged. A 401 carrying an `Accept-Signature` nonce (Groundmark core §5.5.2) is answered
   * once with a new signature over the same request plus that nonce.
   */
  private async sendSigned(
    axios: ReturnType<typeof _axios.create>,
    request: {
      url: string;
      method: string;
      headers: Record<string, string>;
      queryParams: Record<string, unknown>;
      bodyParams: Record<string, unknown>;
      headerParams: string[];
      sign: ActionRequestSigner;
    },
  ) {
    const { method, headers, headerParams, sign } = request;
    for (const name of Object.keys(headers)) {
      if (SIGNATURE_HEADERS.has(name.toLowerCase())) {
        throw new Error(`Action parameters cannot set the ${name.toLowerCase()} header`);
      }
    }
    const url = appendQuery(request.url, request.queryParams);
    let body: string | undefined;
    if (method !== 'get') {
      const serialized = serializeBody(this.config.contentType, request.bodyParams);
      body = serialized.body;
      headers['Content-Type'] = serialized.contentType;
    }
    const send = async (nonce?: string) => {
      const signature = await sign({
        method: method.toUpperCase(),
        url,
        headers: { ...headers },
        body,
        coverHeaders: [...headerParams],
        nonce,
      });
      return axios.request({
        method,
        url,
        headers: { ...headers, ...signature },
        data: body,
        /** Send the signed bytes as they are. */
        transformRequest: [(data: unknown) => data],
      });
    };
    try {
      return await send();
    } catch (error) {
      const response = _axios.isAxiosError(error) ? error.response : undefined;
      const nonce =
        response?.status === 401
          ? challengeNonce(response.headers?.['accept-signature'])
          : undefined;
      if (nonce === undefined) {
        throw error;
      }
      return send(nonce);
    }
  }

  getConfig() {
    return this.config;
  }
}

export class ActionRequest {
  private config: RequestConfig;

  constructor(
    domain: string,
    path: string,
    method: string,
    operation: string,
    isConsequential: boolean,
    contentType: string,
    parameterLocations?: Record<string, Location>,
    aliases?: Map<string, string>,
    bodyPolicy?: z.ZodTypeAny,
  ) {
    this.config = new RequestConfig(
      domain,
      path,
      method,
      operation,
      isConsequential,
      contentType,
      parameterLocations,
      aliases,
      bodyPolicy,
    );
  }

  // Add getters to maintain backward compatibility
  get domain() {
    return this.config.domain;
  }
  get path() {
    return this.config.basePath;
  }
  get method() {
    return this.config.method;
  }
  get operation() {
    return this.config.operation;
  }
  get isConsequential() {
    return this.config.isConsequential;
  }
  get contentType() {
    return this.config.contentType;
  }

  createExecutor() {
    return new RequestExecutor(this.config);
  }

  // Maintain backward compatibility by delegating to a new executor
  setParams(params: Record<string, unknown>) {
    const executor = this.createExecutor();
    executor.setParams(params);
    return executor;
  }

  async setAuth(metadata: ActionMetadata) {
    const executor = this.createExecutor();
    return executor.setAuth(metadata);
  }

  async execute() {
    const executor = this.createExecutor();
    return executor.execute();
  }
}

export function resolveRef<
  T extends
    | OpenAPIV3.ReferenceObject
    | OpenAPIV3.SchemaObject
    | OpenAPIV3.ParameterObject
    | OpenAPIV3.RequestBodyObject,
>(obj: T, components?: OpenAPIV3.ComponentsObject): Exclude<T, OpenAPIV3.ReferenceObject> {
  let depth = 0;
  while ('$ref' in obj && components) {
    if (++depth > SCHEMA_DEPTH_LIMIT) {
      throw new Error('OpenAPI reference chain exceeds the depth limit');
    }
    const refPath = obj.$ref.replace(/^#\/components\//, '').split('/');

    let resolved: unknown = components as Record<string, unknown>;
    for (const segment of refPath) {
      if (typeof resolved === 'object' && resolved !== null && segment in resolved) {
        resolved = (resolved as Record<string, unknown>)[segment];
      } else {
        throw new Error(`Could not resolve reference: ${obj.$ref}`);
      }
    }

    obj = resolved as T;
  }

  return obj as Exclude<T, OpenAPIV3.ReferenceObject>;
}

function sanitizeOperationId(input: string) {
  return input.replace(/[^a-zA-Z0-9_-]/g, '');
}

/** Valid HTTP method names in OpenAPI 3. Used to skip non-operation path-item keys. */
const HTTP_METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);

// Parser ceilings apply to untrusted schemas in both browser and server imports.
const SCHEMA_DEPTH_LIMIT = 64;
const SCHEMA_WORK_LIMIT = 50_000;

function countSchemaWork(budget: { remaining: number }, depth: number) {
  if (--budget.remaining < 0 || depth > SCHEMA_DEPTH_LIMIT) {
    throw new Error('OpenAPI schema exceeds the conversion limit');
  }
}

/** A component can occur in several branches of the same conjunction. */
function conjuncts(
  root: OpenAPIV3.SchemaObject,
  components: OpenAPIV3.ComponentsObject | undefined,
  budget: { remaining: number },
  depth: number,
) {
  const seen = new Set<OpenAPIV3.SchemaObject>();
  function visit(member: OpenAPIV3.SchemaObject, level: number) {
    countSchemaWork(budget, level);
    if (seen.has(member)) {
      return;
    }
    seen.add(member);
    for (const child of member.allOf ?? []) {
      visit(resolveRef(child, components), level + 1);
    }
  }
  visit(root, depth);
  return [...seen];
}

function mergeFields(
  members: OpenAPIV3.SchemaObject[],
  components: OpenAPIV3.ComponentsObject | undefined,
  budget: { remaining: number },
): OpenAPIV3.SchemaObject {
  const properties = new Map<string, OpenAPIV3.SchemaObject | OpenAPIV3.ReferenceObject>();
  const required = new Set<string>();
  for (const member of members) {
    for (const [key, value] of Object.entries(member.properties ?? {})) {
      countSchemaWork(budget, 0);
      const previous = properties.get(key);
      properties.set(
        key,
        previous
          ? { allOf: [resolveRef(previous, components), resolveRef(value, components)] }
          : value,
      );
    }
    for (const key of member.required ?? []) {
      countSchemaWork(budget, 0);
      required.add(key);
    }
  }
  return { properties: Object.fromEntries(properties), required: [...required] };
}

/**
 * Converts an OpenAPI spec to function signatures and request builders.
 */
export function openapiToFunction(
  openapiSpec: OpenAPIV3.Document,
  generateZodSchemas = false,
): {
  functionSignatures: FunctionSignature[];
  requestBuilders: Record<string, ActionRequest>;
  zodSchemas?: Record<string, z.ZodTypeAny>;
} {
  const budget = { remaining: SCHEMA_WORK_LIMIT };
  const functionSignatures: FunctionSignature[] = [];
  const requestBuilders: Record<string, ActionRequest> = {};
  const zodSchemas: Record<string, z.ZodTypeAny> = {};
  const baseUrl = openapiSpec.servers?.[0]?.url ?? '';

  // Iterate over each path and method in the OpenAPI spec
  for (const [path, pathItem] of Object.entries(openapiSpec.paths)) {
    const methods = pathItem as OpenAPIV3.PathItemObject;
    // Path-item-level parameters are shared across all operations on this path.
    // We collect them here and merge them into each operation's own parameters below,
    // with operation-level parameters taking precedence on (name, in) collisions.
    const pathItemParameters = methods.parameters ?? [];

    for (const [method, operation] of Object.entries(methods)) {
      // Skip non-operation keys (parameters, summary, description, servers, $ref, etc.)
      if (!HTTP_METHODS.has(method)) {
        continue;
      }
      const paramLocations: Record<string, Location> = Object.create(null);
      const aliases = new Map<string, string>();
      let bodyPolicy: z.ZodTypeAny | undefined;
      const operationObj = operation as OpenAPIV3.OperationObject & {
        'x-openai-isConsequential'?: boolean;
      } & {
        'x-strict'?: boolean;
      };

      // Operation ID is used as the function name
      const defaultOperationId = `${method}_${path}`;
      const operationId = operationObj.operationId || sanitizeOperationId(defaultOperationId);
      const description = operationObj.summary || operationObj.description || '';
      const isStrict = operationObj['x-strict'] ?? false;

      const parametersSchema: OpenAPISchema = {
        type: 'object',
        properties: Object.create(null),
        required: [],
      };

      let contentType = '';
      let resolvedSchema: OpenAPIV3.SchemaObject = {};
      if (operationObj.requestBody) {
        const requestBody = resolveRef(
          operationObj.requestBody,
          openapiSpec.components,
        ) as RequestBodyObject;
        const content = requestBody.content;
        contentType = Object.keys(content ?? {})[0];
        const schema = content?.[contentType]?.schema;
        const body = resolveRef(schema ?? {}, openapiSpec.components);
        const members = conjuncts(body, openapiSpec.components, budget, 0);
        resolvedSchema = body.allOf ? mergeFields(members, openapiSpec.components, budget) : body;
        const policies = members.flatMap((member) =>
          member.additionalProperties === undefined ? [] : [member.additionalProperties],
        );
        const required = new Set(resolvedSchema.required);
        if (policies.length || required.size) {
          const schemas = policies
            .filter(
              (policy): policy is OpenAPIV3.SchemaObject | OpenAPIV3.ReferenceObject =>
                typeof policy === 'object',
            )
            .map((policy) => resolveRef(policy, openapiSpec.components));
          if (policies.length) {
            parametersSchema.additionalProperties =
              schemas.length > 1 ? { allOf: schemas } : (schemas[0] ?? true);
          }
          if (policies.includes(false)) {
            parametersSchema.additionalProperties = false;
          }
          const checks = members.flatMap((member) => {
            const additional = member.additionalProperties;
            if (additional === undefined || additional === true) {
              return [];
            }
            const declared = new Set(Object.keys(member.properties ?? {}));
            const entry =
              additional === false
                ? z.never()
                : openAPISchemaToZod(
                    resolveRef(additional, openapiSpec.components) as OpenAPISchema,
                    openapiSpec.components,
                    budget,
                  );
            return entry ? [{ declared, entry }] : [];
          });
          if (checks.length > SCHEMA_DEPTH_LIMIT) {
            throw new Error('OpenAPI intersection exceeds the conversion limit');
          }
          bodyPolicy = z.record(z.string(), z.unknown()).superRefine((values, ctx) => {
            for (const key of required) {
              if (!Object.prototype.hasOwnProperty.call(values, key)) {
                ctx.addIssue({ code: 'custom', path: [key], message: 'Required body field' });
              }
            }
            for (const [key, value] of Object.entries(values)) {
              for (const { declared, entry } of checks) {
                if (declared.has(key)) {
                  continue;
                }
                const result = entry.safeParse(value);
                if (!result.success) {
                  for (const issue of result.error.issues) {
                    ctx.addIssue({
                      code: 'custom',
                      message: issue.message,
                      path: [key, ...issue.path],
                    });
                  }
                }
              }
            }
          });
        }
        contentType = contentType ?? 'application/json';
      }

      const operationParams = (operationObj.parameters ?? []).map((param) =>
        resolveRef(param, openapiSpec.components),
      );
      const overrides = new Set(operationParams.map((param) => `${param.in}:${param.name}`));
      const inherited = pathItemParameters
        .map((param) => resolveRef(param, openapiSpec.components))
        .filter((param) => !overrides.has(`${param.in}:${param.name}`));
      const fields = [...inherited, ...operationParams]
        .filter((param) => param.name && param.schema)
        .map((param) => ({
          name: param.name,
          location: (param.in === 'cookie' ? 'query' : param.in) as Location,
          schema: resolveRef(param.schema!, openapiSpec.components),
          required: param.required,
          description: param.description,
        }));
      const implicit = [...new Set(resolvedSchema.required)].filter(
        (name) => !Object.prototype.hasOwnProperty.call(resolvedSchema.properties ?? {}, name),
      );
      fields.unshift(
        ...implicit.map((name) => ({
          name,
          location: 'body' as const,
          required: true,
          schema: {},
          description: undefined,
        })),
      );
      for (const [name, property] of Object.entries(resolvedSchema.properties ?? {})) {
        fields.push({
          name,
          location: 'body',
          schema: resolveRef(property, openapiSpec.components),
          required: resolvedSchema.required?.includes(name),
          description: undefined,
        });
      }

      // The last declaration historically owns the flat key, including body fields.
      const winners = new Map(fields.map((field) => [field.name, field]));
      const reserved = new Set(winners.keys());
      const collisions = new Set<string>();
      for (const field of fields) {
        let key = field.name;
        if (winners.get(key) !== field) {
          collisions.add(key);
          const prefix = `${field.location}_${key}`;
          key = prefix;
          let suffix = 2;
          while (reserved.has(key)) {
            countSchemaWork(budget, 0);
            key = `${prefix}_${suffix++}`;
          }
          reserved.add(key);
          aliases.set(key, field.name);
        }
        parametersSchema.properties[key] = collisions.has(field.name)
          ? {
              ...field.schema,
              description: [
                field.description ?? field.schema.description,
                `Request location: ${field.location} (${field.name}).`,
              ]
                .filter(Boolean)
                .join(' '),
            }
          : field.schema;
        if (field.required) {
          parametersSchema.required.push(key);
        }
        paramLocations[key] = field.location;
      }

      const functionSignature = new FunctionSignature(
        operationId,
        description,
        parametersSchema,
        isStrict,
      );
      functionSignatures.push(functionSignature);

      const actionRequest = new ActionRequest(
        baseUrl,
        path,
        method,
        operationId,
        !!(operationObj['x-openai-isConsequential'] ?? false),
        contentType,
        paramLocations,
        aliases,
        bodyPolicy,
      );

      requestBuilders[operationId] = actionRequest;

      if (generateZodSchemas && (fields.length > 0 || bodyPolicy)) {
        const schema = openAPISchemaToZod(parametersSchema, openapiSpec.components, budget);
        if (bodyPolicy) {
          const policy = bodyPolicy;
          const envelope = schema instanceof z.ZodObject ? schema : z.object({});
          zodSchemas[operationId] = envelope.passthrough().superRefine((args, ctx) => {
            const body = Object.fromEntries(
              Object.entries(args)
                .filter(
                  ([key]) =>
                    paramLocations[key] === 'body' || (!paramLocations[key] && method !== 'get'),
                )
                .map(([key, value]) => [aliases.get(key) ?? key, value]),
            );
            const result = policy.safeParse(body);
            if (!result.success) {
              for (const issue of result.error.issues) {
                ctx.addIssue({ code: 'custom', message: issue.message, path: issue.path });
              }
            }
          });
        } else if (schema) {
          zodSchemas[operationId] = schema;
        }
      }
    }
  }

  return { functionSignatures, requestBuilders, zodSchemas };
}

export type ValidationResult = {
  status: boolean;
  message: string;
  spec?: OpenAPIV3.Document;
  serverUrl?: string;
};

/**
 * Cross-platform IP validation (works in Node.js and browser).
 * @param input - String to check if it's an IP address
 * @returns 0 if not IP, 4 for IPv4, 6 for IPv6
 */
function isIP(input: string): number {
  // IPv4 regex - matches 0.0.0.0 to 255.255.255.255
  const ipv4Regex =
    /^(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/;

  if (ipv4Regex.test(input)) {
    return 4;
  }

  // IPv6 regex - simplified but covers most cases
  // Handles compressed (::), full, and mixed notations
  const ipv6Regex =
    /^(([0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:)|fe80:(:[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]{1,}|::(ffff(:0{1,4}){0,1}:){0,1}((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])|([0-9a-fA-F]{1,4}:){1,4}:((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9]))$/;

  if (ipv6Regex.test(input)) {
    return 6;
  }

  return 0;
}

/**
 * Extracts domain from URL (protocol + hostname).
 * @param url - URL to extract from
 * @returns Protocol and hostname (e.g., "https://example.com")
 */
export function extractDomainFromUrl(url: string): string {
  try {
    /** Parsed URL object */
    const parsedUrl = new URL(url);
    // Preserve brackets for IPv6 addresses using isIP
    const ipVersion = isIP(parsedUrl.hostname);
    const hostname = ipVersion === 6 ? `[${parsedUrl.hostname}]` : parsedUrl.hostname;
    return `${parsedUrl.protocol}//${hostname}`;
  } catch {
    throw new Error(`Invalid URL format: ${url}`);
  }
}

export type DomainValidationResult = {
  isValid: boolean;
  message?: string;
  normalizedSpecDomain?: string;
  normalizedClientDomain?: string;
};

function getExplicitPort(value: string): string | null {
  const normalizedValue = value.trim();
  const protocolSeparatorIndex = normalizedValue.indexOf('://');
  const hasProtocol = protocolSeparatorIndex !== -1;
  const authorityAndPath = hasProtocol
    ? normalizedValue.slice(protocolSeparatorIndex + 3)
    : normalizedValue;

  let port: string;
  try {
    const parsedUrl = new URL(hasProtocol ? normalizedValue : `https://${normalizedValue}`);
    port = parsedUrl.port;

    // WHATWG URL parsing removes explicit default ports, so parse the same authority with
    // the alternate HTTP scheme to distinguish an explicit port from an omitted one.
    if (!port && (parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:')) {
      const alternateProtocol = parsedUrl.protocol === 'http:' ? 'https:' : 'http:';
      port = new URL(`${alternateProtocol}//${authorityAndPath}`).port;
    }
  } catch {
    return null;
  }

  if (!port) {
    return null;
  }

  const parsedPort = Number(port);
  if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
    throw new Error(`Invalid port in domain: ${value}`);
  }

  return String(parsedPort);
}

function getDefaultActionPort(protocol: string): string {
  return protocol === 'https:' ? '443' : '80';
}

/**
 * Validates client domain matches OpenAPI spec server URL domain (SSRF prevention).
 * @param clientProvidedDomain - Domain from client (with/without protocol)
 * @param specServerUrl - Server URL from OpenAPI spec
 * @returns Validation result with normalized domains
 */
export function validateActionDomain(
  clientProvidedDomain: string,
  specServerUrl: string,
): DomainValidationResult {
  try {
    /** Parsed spec URL */
    const specUrl = new URL(specServerUrl);

    if (specUrl.protocol !== 'http:' && specUrl.protocol !== 'https:') {
      return {
        isValid: false,
        message: `Invalid protocol: Only HTTP and HTTPS are allowed, got ${specUrl.protocol}`,
      };
    }

    /** Spec hostname only */
    const specHostname = specUrl.hostname;
    /** Spec domain with protocol (handle IPv6 brackets) */
    const specIpVersion = isIP(specHostname);
    const normalizedSpecDomain =
      specIpVersion === 6
        ? `${specUrl.protocol}//[${specHostname}]`
        : `${specUrl.protocol}//${specHostname}`;

    /** Extract hostname from client domain if it's a full URL */
    let clientHostname = clientProvidedDomain;
    let clientHasProtocol = false;
    const clientExplicitPort = getExplicitPort(clientProvidedDomain);

    // Check for any protocol in the client domain
    if (clientProvidedDomain.includes('://')) {
      if (
        !clientProvidedDomain.startsWith('http://') &&
        !clientProvidedDomain.startsWith('https://')
      ) {
        return {
          isValid: false,
          message: `Invalid protocol: Only HTTP and HTTPS are allowed in client domain`,
        };
      }
      try {
        const clientUrl = new URL(clientProvidedDomain);
        clientHostname = clientUrl.hostname;
        clientHasProtocol = true;
      } catch {
        // If parsing fails, treat as hostname
        clientHasProtocol = false;
      }
    } else if (clientExplicitPort !== null) {
      const clientUrl = new URL(`https://${clientProvidedDomain}`);
      clientHostname = clientUrl.hostname;
    }

    /** Normalize IPv6 addresses by removing brackets for comparison */
    const normalizedClientHostname = clientHostname.replace(/^\[(.+)\]$/, '$1');
    const normalizedSpecHostname = specHostname.replace(/^\[(.+)\]$/, '$1');

    /** Check if hostname is valid IP using cross-platform isIP */
    const isIPAddress = isIP(normalizedClientHostname) !== 0;

    /** Normalized client domain */
    let normalizedClientDomain: string;
    if (clientHasProtocol) {
      normalizedClientDomain = extractDomainFromUrl(clientProvidedDomain);
    } else {
      // No protocol specified by client
      if (isIPAddress) {
        // IPs inherit protocol from spec (for legitimate internal services)
        const ipVersion = isIP(normalizedClientHostname);
        const hostname =
          ipVersion === 6 && !clientHostname.startsWith('[')
            ? `[${normalizedClientHostname}]`
            : clientHostname;
        normalizedClientDomain = `${specUrl.protocol}//${hostname}`;
      } else {
        // Domain names default to HTTPS for security (forces explicit protocol)
        normalizedClientDomain = `https://${clientHostname}`;
      }
    }

    const domainMatches =
      normalizedSpecDomain === normalizedClientDomain ||
      (!clientHasProtocol && isIPAddress && normalizedClientHostname === normalizedSpecHostname);

    if (!domainMatches) {
      return {
        isValid: false,
        message: `Domain mismatch: Client provided '${clientProvidedDomain}', but spec uses '${specHostname}'`,
        normalizedSpecDomain,
        normalizedClientDomain,
      };
    }

    if (clientExplicitPort !== null) {
      const specEffectivePort = specUrl.port || getDefaultActionPort(specUrl.protocol);
      if (clientExplicitPort !== specEffectivePort) {
        return {
          isValid: false,
          message: `Port mismatch: Client provided '${clientProvidedDomain}', but spec uses effective port '${specEffectivePort}'`,
          normalizedSpecDomain,
          normalizedClientDomain,
        };
      }
    }

    return {
      isValid: true,
      normalizedSpecDomain,
      normalizedClientDomain,
    };
  } catch (error) {
    return {
      isValid: false,
      message: `Failed to validate domain: ${error instanceof Error ? error.message : 'Unknown error'}`,
    };
  }
}

/**
 * Validates and parses an OpenAPI spec.
 */
export function validateAndParseOpenAPISpec(specString: string): ValidationResult {
  try {
    let parsedSpec;
    try {
      parsedSpec = JSON.parse(specString);
    } catch {
      parsedSpec = load(specString);
    }

    // Check for servers
    if (
      !parsedSpec.servers ||
      !Array.isArray(parsedSpec.servers) ||
      parsedSpec.servers.length === 0
    ) {
      return { status: false, message: 'Could not find a valid URL in `servers`' };
    }

    if (!parsedSpec.servers[0].url) {
      return { status: false, message: 'Could not find a valid URL in `servers`' };
    }

    // Check for paths
    const paths = parsedSpec.paths;
    if (!paths || typeof paths !== 'object' || Object.keys(paths).length === 0) {
      return { status: false, message: 'No paths found in the OpenAPI spec.' };
    }

    const components = parsedSpec.components?.schemas || {};
    const messages = [];

    for (const [path, methods] of Object.entries(paths)) {
      for (const [httpMethod, operation] of Object.entries(methods as OpenAPIV3.PathItemObject)) {
        // Ensure operation is a valid operation object
        const { responses } = operation as OpenAPIV3.OperationObject | { responses: undefined };
        if (typeof operation === 'object' && responses) {
          for (const [statusCode, response] of Object.entries(responses)) {
            const content = (response as OpenAPIV3.ResponseObject).content as MediaTypeObject;
            if (content && content['application/json'] && content['application/json'].schema) {
              const schema = content['application/json'].schema;
              if ('$ref' in schema && typeof schema.$ref === 'string') {
                const refName = schema.$ref.split('/').pop();
                if (refName && !components[refName]) {
                  messages.push(
                    `In context=('paths', '${path}', '${httpMethod}', '${statusCode}', 'response', 'content', 'application/json', 'schema'), reference to unknown component ${refName}; using empty schema`,
                  );
                }
              }
            }
          }
        }
      }
    }

    return {
      status: true,
      message: messages.join('\n') || 'OpenAPI spec is valid.',
      spec: parsedSpec,
      serverUrl: parsedSpec.servers[0].url,
    };
  } catch (error) {
    console.error(error);
    return { status: false, message: 'Error parsing OpenAPI spec.' };
  }
}
