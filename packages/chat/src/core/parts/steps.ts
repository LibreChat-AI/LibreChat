import type { A2AStepArgs } from 'librechat-data-provider';
import { parseJsonField } from './parseJsonField';

type StoredArgs = string | Record<string, unknown> | undefined;

/** The arguments of a remote agent's step, also from a preview that ends in the middle of them. */
export function readA2AStep(args: StoredArgs): Required<Omit<A2AStepArgs, 'cut'>> & {
  shortened: boolean;
} {
  return {
    tool: parseJsonField(args, 'tool'),
    host: parseJsonField(args, 'host'),
    input: parseJsonField(args, 'input'),
    shortened: parseJsonField(args, 'cut') !== '',
  };
}
