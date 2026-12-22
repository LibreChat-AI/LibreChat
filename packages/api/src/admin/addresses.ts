import { getAtPath } from '@librechat/data-schemas';
import { EModelEndpoint } from 'librechat-data-provider';
import type { ConfigOverrideIssue } from '@librechat/data-schemas';
import type { TCustomConfig } from 'librechat-data-provider';
import { getDestinationValues, getEndpointIdentity } from '~/app/rebinding';
import { getInternalAddress } from '~/endpoints/address';

/** The `params.reason` of the `custom` issue a write gets for a private endpoint address. */
export const PRIVATE_ADDRESS = 'private_address';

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
 * librechat.yaml. No name is resolved, so an answer never tells which internal names exist: a
 * name that turns out to be private is refused when it is used. An address the document already
 * held, or one librechat.yaml gives the same entry, is left alone, so it does not block a write
 * to the rest of the document.
 */
export function getPrivateAddressIssues({
  candidate,
  stored,
  yaml,
}: {
  candidate: ConfigDocument;
  stored: ConfigDocument;
  yaml: ConfigDocument;
}): ConfigOverrideIssue[] {
  const fields = getAddressFields(candidate);
  if (fields.length === 0) {
    return [];
  }
  const allowedAddresses = yaml?.endpoints?.allowedAddresses;
  const known = new Set(
    [...getAddressFields(stored), ...getAddressFields(yaml)].map(({ owner, value }) =>
      JSON.stringify([owner, value]),
    ),
  );
  return fields.flatMap(({ owner, segments, value }): ConfigOverrideIssue[] => {
    const address = known.has(JSON.stringify([owner, value]))
      ? null
      : getInternalAddress(value, allowedAddresses);
    return address == null
      ? []
      : [
          {
            path: segments.join('.'),
            segments,
            code: 'custom',
            params: { reason: PRIVATE_ADDRESS, address },
          },
        ];
  });
}
