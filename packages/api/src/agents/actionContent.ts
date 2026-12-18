import yaml from 'js-yaml';
import {
  hasActivePiiFields,
  hasActivePiiPatterns,
  openapiToFunction,
} from 'librechat-data-provider';
import type { FiltersConfig } from 'librechat-data-provider';
import type { ActionContentInput } from '~/protection';
import { extractActionContent, inspectContentWithTraversal } from '~/protection';
import { contentFilterBlockResponse } from '~/middleware/contentFilter';

/** An action as the action routes store it; the spec is the YAML or JSON text. */
export type FilterableAction = ActionContentInput & {
  readonly metadata?: ActionContentInput['metadata'] & { readonly raw_spec?: unknown };
};

/** A refused action: the stable code, with the status and body the action routes answer with. */
export type ActionContentCheck =
  | { ok: true }
  | { ok: false; error: { code: string; status: number; body: object } };

const ALLOWED: ActionContentCheck = { ok: true };

/** The functions an action's spec generates, which the filter inspects as the model sees them. */
function withFunctions<T extends FilterableAction>(action: T): T {
  const rawSpec = action.metadata?.raw_spec;
  if (typeof rawSpec !== 'string') {
    return action;
  }
  let spec: unknown;
  try {
    spec = JSON.parse(rawSpec);
  } catch {
    try {
      spec = yaml.load(rawSpec);
    } catch {
      return action;
    }
  }
  const doc = spec as { servers?: Array<{ url?: string }>; paths?: object } | null;
  if (
    doc == null ||
    typeof doc !== 'object' ||
    !Array.isArray(doc.servers) ||
    !doc.servers[0]?.url ||
    doc.paths == null ||
    typeof doc.paths !== 'object' ||
    Object.keys(doc.paths).length === 0
  ) {
    return action;
  }
  try {
    const { functionSignatures } = openapiToFunction(
      doc as Parameters<typeof openapiToFunction>[0],
    );
    return { ...action, functions: functionSignatures };
  } catch {
    return action;
  }
}

/**
 * Runs the action content filters over each action's metadata and the functions its spec
 * generates. A finding refuses with the content-filter body; an uninspectable traversal refuses
 * with its own protected body. Pure: the caller decides how to answer.
 */
export function checkActionContent(
  actions: readonly FilterableAction[],
  filters: FiltersConfig | undefined,
): ActionContentCheck {
  const active =
    hasActivePiiPatterns(filters?.actionMetadata?.pii) ||
    hasActivePiiPatterns(filters?.agentInstructions?.pii) ||
    hasActivePiiFields(filters?.toolArguments?.pii, ['name', 'arguments']);
  if (!active || actions.length === 0) {
    return ALLOWED;
  }
  let traversal: { statusCode: number; body: object } | undefined;
  for (const action of actions.map(withFunctions)) {
    const inspection = inspectContentWithTraversal(() => extractActionContent(action), {
      filters,
    });
    if (inspection.finding != null) {
      const body = contentFilterBlockResponse(inspection.finding);
      return { ok: false, error: { code: body.error, status: 400, body } };
    }
    traversal ??= inspection.traversalError ?? undefined;
  }
  if (traversal != null) {
    const { statusCode: status, body } = traversal;
    return {
      ok: false,
      error: { code: String((body as { error?: unknown }).error), status, body },
    };
  }
  return ALLOWED;
}
