/** The server's message for a failed admin call, when it sent one. */
export function apiErrorMessage(error: unknown): string | undefined {
  const data = (error as { response?: { data?: { message?: unknown } } } | undefined)?.response
    ?.data;
  return typeof data?.message === 'string' && data.message ? data.message : undefined;
}
