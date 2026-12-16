import axios from 'axios';
import type { TArtifactError } from 'librechat-data-provider';

/** What the artifact routes said went wrong, or nothing when the answer came from elsewhere. */
export function artifactError(error: unknown): TArtifactError['error'] | undefined {
  return axios.isAxiosError<Partial<TArtifactError> | undefined>(error)
    ? error.response?.data?.error
    : undefined;
}
