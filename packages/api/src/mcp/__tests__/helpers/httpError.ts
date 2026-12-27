import { SdkErrorCode, SdkHttpError } from '@modelcontextprotocol/client';

/** The error of the SDK's HTTP transport for an answer with this status. */
export const httpError = (status: number, message: string): SdkHttpError =>
  new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, message, { status });
