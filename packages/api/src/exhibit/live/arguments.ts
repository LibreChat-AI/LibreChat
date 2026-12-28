import type { TLiveCall, TLiveParam } from 'librechat-data-provider';
import { isDay } from './declare';

type Fits = (param: TLiveParam, value: unknown) => boolean;

const fits: Fits = (param, value) => {
  switch (param.type) {
    case 'enum':
      return param.values.some((allowed) => allowed === value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'date':
      return typeof value === 'string' && isDay(value) && value >= param.min && value <= param.max;
    case 'integer':
      return (
        Number.isSafeInteger(value) && Number(value) >= param.min && Number(value) <= param.max
      );
  }
};

/**
 * What the server of a call receives: the fixed arguments of the stored version, and the values of
 * the page for the declared parameters, all of them and no others. Null when the page sent anything
 * else, so that nothing reaches a server that the person was not shown.
 */
export function buildArguments(
  { arguments: fixed, params }: Pick<TLiveCall, 'arguments' | 'params'>,
  values: Record<string, unknown>,
): Record<string, unknown> | null {
  const names = Object.keys(params);
  const sent = new Map(Object.entries(values));
  if (sent.size !== names.length || !names.every((name) => fits(params[name], sent.get(name)))) {
    return null;
  }
  return Object.fromEntries([...Object.entries(fixed), ...sent]);
}
