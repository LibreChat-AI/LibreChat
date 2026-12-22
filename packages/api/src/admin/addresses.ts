import { getAtPath } from '@librechat/data-schemas';
import { EModelEndpoint } from 'librechat-data-provider';
import type { ConfigOverrideIssue } from '@librechat/data-schemas';
import type { TCustomConfig } from 'librechat-data-provider';
import type { RefusedReference } from '~/app/destinations';
import { getDestinationValues, getEndpointIdentity } from '~/app/rebinding';
import { ENV_DESTINATION_NOT_ALLOWED } from '~/app/destinations';
import { isConfiguredCodeAddress } from '~/code/address';
import { getInternalAddress } from '~/endpoints/address';
import { isCodeApiJwtAuthEnabled } from '~/auth/codeapi';
import { locateRebinding } from '~/app/overrides';

/** The `params.reason` of the `custom` issue a write gets for a private endpoint address. */
export const PRIVATE_ADDRESS = 'private_address';
/** Its reason for a code environment whose address librechat.yaml has to list first. */
export const UNLISTED_CODE_ENVIRONMENT = 'unlisted_code_environment';

type ConfigDocument = Partial<TCustomConfig> | null | undefined;

interface AddressField {
  /** The entry and field an address belongs to, wherever the entry sits in its list. */
  owner: string;
  segments: string[];
  value: string;
}

function toField(owner: string[], segments: string[], value: unknown): AddressField[] {
  return typeof value === 'string'
    ? [{ owner: JSON.stringify(owner), segments, value: value.trim() }]
    : [];
}

/** The client options in a record that hold an address, such as `anthropicApiUrl`. */
function getOptionFields(owner: string[], segments: string[], options: unknown): AddressField[] {
  if (options == null || typeof options !== 'object') {
    return [];
  }
  return Object.entries(options).flatMap(([key, value]) =>
    getDestinationValues({ [key]: value }).flatMap((address) =>
      toField([...owner, key], [...segments, key], address),
    ),
  );
}

function getListedEntries(config: ConfigDocument, segments: string[]): unknown[] {
  const entries = getAtPath(config, segments);
  return Array.isArray(entries) ? entries : [];
}

/** The addresses of the code environments a config document holds. */
function getCodeFields(config: ConfigDocument): AddressField[] {
  const at = ['endpoints', EModelEndpoint.agents, 'statefulCodeSessions', 'environments'];
  return getListedEntries(config, at).flatMap((entry, index) =>
    toField(
      ['code', String(getAtPath(entry, ['id']))],
      [...at, String(index), 'baseURL'],
      getAtPath(entry, ['baseURL']),
    ),
  );
}

/** Every address of a model endpoint a config document holds. */
function getAddressFields(config: ConfigDocument): AddressField[] {
  const custom = ['endpoints', EModelEndpoint.custom];
  const groups = ['endpoints', EModelEndpoint.azureOpenAI, 'groups'];
  const groupMap = ['endpoints', EModelEndpoint.azureOpenAI, 'groupMap'];
  const parameters = ['summarization', 'parameters'];
  return [
    ...getListedEntries(config, custom).flatMap((entry, index) => {
      const owner = ['custom', getEndpointIdentity(String(getAtPath(entry, ['name'])))];
      const at = [...custom, String(index)];
      return [
        ...toField(owner, [...at, 'baseURL'], getAtPath(entry, ['baseURL'])),
        ...getOptionFields(owner, [...at, 'addParams'], getAtPath(entry, ['addParams'])),
      ];
    }),
    ...getListedEntries(config, groups).flatMap((entry, index) =>
      toField(
        ['azure', String(getAtPath(entry, ['group']))],
        [...groups, String(index), 'baseURL'],
        getAtPath(entry, ['baseURL']),
      ),
    ),
    ...Object.entries(getAtPath(config, groupMap) ?? {}).flatMap(([name, group]) =>
      toField(['azure', name], [...groupMap, name, 'baseURL'], getAtPath(group, ['baseURL'])),
    ),
    ...getOptionFields(['summarization'], parameters, getAtPath(config, parameters)),
  ];
}

/**
 * The addresses a write would store that are private as written and not exempted in
 * librechat.yaml, and, while Code API requests carry a token, those of code environments
 * librechat.yaml does not list. No name is resolved, so an answer never tells which internal names exist: a
 * name that turns out to be private is refused when it is used. An address the document already
 * held, or one librechat.yaml gives the same entry, is left alone, so it does not block a write
 * to the rest of the document.
 */
export function getStoredAddressIssues({
  candidate,
  stored,
  yaml,
}: {
  candidate: ConfigDocument;
  stored: ConfigDocument;
  yaml: ConfigDocument;
}): ConfigOverrideIssue[] {
  const fields = getAddressFields(candidate);
  const codeFields = getCodeFields(candidate).filter(
    ({ value }) => !isConfiguredCodeAddress(yaml, value),
  );
  if (fields.length === 0 && codeFields.length === 0) {
    return [];
  }
  const allowedAddresses = yaml?.endpoints?.allowedAddresses;
  const known = new Set(
    [...getAddressFields(stored), ...getCodeFields(stored), ...getAddressFields(yaml)].map(
      ({ owner, value }) => JSON.stringify([owner, value]),
    ),
  );
  const isNew = ({ owner, value }: AddressField) => !known.has(JSON.stringify([owner, value]));
  const toIssue = (
    { segments }: AddressField,
    params: ConfigOverrideIssue['params'],
  ): ConfigOverrideIssue => ({ path: segments.join('.'), segments, code: 'custom', params });
  const listed = isCodeApiJwtAuthEnabled();
  return [
    ...(listed ? codeFields : [])
      .filter(isNew)
      .map((field) => toIssue(field, { reason: UNLISTED_CODE_ENVIRONMENT })),
    ...[...fields, ...(listed ? [] : codeFields)].filter(isNew).flatMap((field) => {
      const address = getInternalAddress(field.value, allowedAddresses);
      return address == null ? [] : [toIssue(field, { reason: PRIVATE_ADDRESS, address })];
    }),
  ];
}

/**
 * The `${NAME}` references a write would leave without an address they are paired with
 * (`~/app/destinations`). One the stored document already holds is left alone, so it does not
 * block a write to the rest of the document.
 */
export function getDestinationIssues({
  candidate,
  refused,
  known,
}: {
  candidate: ConfigDocument;
  refused: RefusedReference[];
  known: RefusedReference[];
}): ConfigOverrideIssue[] {
  const toKey = (reference: RefusedReference) => JSON.stringify(reference);
  const held = new Set(known.map(toKey));
  return refused
    .filter((reference) => !held.has(toKey(reference)))
    .map(({ name, segments: at }) => {
      const segments = locateRebinding(candidate, at, 'resolved') ?? at;
      const params = { reason: ENV_DESTINATION_NOT_ALLOWED, variable: name };
      return { path: segments.join('.'), segments, code: 'custom', params };
    });
}
