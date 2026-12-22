import axios from 'axios';
import { ErrorTypes } from 'librechat-data-provider';
import type { TArtifactError } from 'librechat-data-provider';

/** What the artifact routes said went wrong, or nothing when the answer came from elsewhere. */
export function artifactError(error: unknown): TArtifactError['error'] | undefined {
  return axios.isAxiosError<Partial<TArtifactError> | undefined>(error)
    ? error.response?.data?.error
    : undefined;
}

/** The deployment's content rules refuse it, so sending the same again cannot work. */
export function isArtifactBlocked(error: unknown): boolean {
  return (
    axios.isAxiosError<{ error?: unknown } | undefined>(error) &&
    error.response?.data?.error === ErrorTypes.CONTENT_FILTER_BLOCK
  );
}

/** Deleted or no longer shared with this person. The server does not always say which. */
export function isArtifactGone(error: unknown): boolean {
  const code = artifactError(error)?.code;
  /** A role that may not use artifacts is refused before the routes are reached, without a code. */
  const isRefused = axios.isAxiosError(error) && error.response?.status === 403;
  return isRefused || code === 'not_found' || code === 'forbidden';
}
