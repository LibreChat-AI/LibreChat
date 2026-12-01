import type { Admission, Source, SourceDeps } from '../provider';
import type { LinearSettings } from './settings';

/**
 * Linear as a deployment with these settings can ask it. One application serves every tenant,
 * so one signing secret checks every delivery and the verified body names the workspace. The
 * deployment's tolerance for the signed time is applied by the provider's `open`.
 *
 * Nothing is asked of Linear yet: there is no actor rule, so a subscription that lets in only
 * actors who may write starts nothing, and an install change is acknowledged as an event
 * nothing listens for, until a workspace's tokens are stored with its connection.
 */
export function openLinear(settings: LinearSettings, _deps: SourceDeps): Source {
  const admission: Admission = { secrets: [settings.secret] };
  return { admit: () => admission };
}
