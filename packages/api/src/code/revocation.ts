import { logger } from '@librechat/data-schemas';
import { EModelEndpoint } from 'librechat-data-provider';
import type { AppConfig, CodeEnvironmentDocument } from '@librechat/data-schemas';
import type { CodeEnvironmentConfig } from '~/agents/execution';
import type { CodeBridgeFetch } from './bridge';
import { CodeBridgeLifecycleError, revokeCodeBridgeWorker } from './bridge';
import { normalizeCodeBaseURL } from './url';

/** The control plane a worker was paired with, as saved when it was paired. */
export type PairedControlPlane = Pick<CodeEnvironmentDocument, 'baseURL' | 'controlPlaneId'>;

export type PairedWorker = PairedControlPlane &
  Pick<CodeEnvironmentDocument, 'revocationTokenEnv'> & { workerId: string };

/**
 * The control plane in librechat.yaml a worker was paired with, or `undefined` once that is gone
 * or has another address. `deploymentConfig` is the `baseOnly` config: the bridge token goes only
 * to addresses librechat.yaml has now, never to one that is merely saved with a worker.
 */
export function findPairedControlPlane(
  deploymentConfig: AppConfig,
  { baseURL, controlPlaneId }: PairedControlPlane,
): CodeEnvironmentConfig | undefined {
  const address = normalizeCodeBaseURL(baseURL);
  const environments: readonly CodeEnvironmentConfig[] =
    deploymentConfig.endpoints?.[EModelEndpoint.agents]?.statefulCodeSessions?.environments ?? [];
  return environments.find(
    (environment) =>
      environment.id === controlPlaneId &&
      environment.type === 'attached' &&
      environment.owner === 'deployment' &&
      address != null &&
      normalizeCodeBaseURL(environment.baseURL) === address,
  );
}

/** Says that a worker is removed here while its credential stays valid on the bridge. */
export function reportUntoldBridge(workerId: string, controlPlaneId: string): void {
  logger.warn(
    `[code-environments] Worker ${JSON.stringify(workerId)} is removed here only. The bridge was not told, because librechat.yaml no longer has the code environment ${JSON.stringify(controlPlaneId)} at the address the worker was paired with. If that bridge still runs, revoke the worker there.`,
  );
}

/**
 * Tells the bridge to revoke a paired worker. When librechat.yaml no longer has its control plane
 * at the saved address, nothing is sent, that is logged, and the caller goes on with the removal.
 * Any other failure throws a {@link CodeBridgeLifecycleError}, so that the caller can try again.
 */
export async function revokePairedWorker({
  worker,
  fetchImpl,
  readSecret,
  deploymentConfig,
}: {
  worker: PairedWorker;
  fetchImpl?: CodeBridgeFetch;
  readSecret: (name: string) => string | undefined;
  deploymentConfig: AppConfig;
}): Promise<void> {
  const controlPlane = findPairedControlPlane(deploymentConfig, worker);
  if (controlPlane == null) {
    reportUntoldBridge(worker.workerId, worker.controlPlaneId);
    return;
  }
  const tokenEnv = controlPlane.pairing?.tokenEnv ?? worker.revocationTokenEnv;
  const token = tokenEnv == null ? undefined : readSecret(tokenEnv)?.trim();
  if (!token) {
    throw new CodeBridgeLifecycleError('unconfigured');
  }
  await revokeCodeBridgeWorker({
    token,
    fetchImpl,
    baseURL: controlPlane.baseURL,
    workerId: worker.workerId,
  });
}
