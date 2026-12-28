import type { TEndpoint, TSideCallModelParameters } from 'librechat-data-provider';

/** One place that can configure an endpoint, such as `endpoints.all` or a provider's own block. */
export type EndpointLayer = Partial<TEndpoint> | undefined;

type ParameterField =
  | 'titleModelParameters'
  | 'activityModelParameters'
  | 'activityPhaseModelParameters'
  | 'reasoningLabelModelParameters';

/**
 * The model settings of a side call (title or label), whole from the first layer that has them.
 * `layers` runs from the highest down, and `choice` names the fields that set the model and
 * endpoint of the call. Settings below the first layer that sets one of those fields are ignored,
 * since they were written for a different model.
 */
export function pickModelParameters(
  layers: EndpointLayer[],
  field: ParameterField,
  choice: Array<keyof TEndpoint>,
): TSideCallModelParameters | undefined {
  const chosen = layers.findIndex((layer) => choice.some((key) => layer?.[key] != null));
  const allowed = chosen === -1 ? layers : layers.slice(0, chosen + 1);
  return allowed.find((layer) => layer?.[field] != null)?.[field];
}
