import { AuthType } from 'librechat-data-provider';

export interface OCRAuthValue {
  value?: string;
  source: 'deployment' | 'user';
}

export interface OCRAuthResult {
  values: Record<string, OCRAuthValue>;
  trustedBaseURL?: string;
}

export interface OCRAuthParams {
  userId: string;
  authFields: string[];
  optional?: Set<string>;
}

export function createOCRAuthLoader({
  env,
  getUserPluginAuthValue,
}: {
  env: NodeJS.ProcessEnv;
  getUserPluginAuthValue: (
    userId: string,
    field: string,
    throwError: boolean,
  ) => Promise<string | null>;
}): (params: OCRAuthParams) => Promise<OCRAuthResult> {
  return async ({ userId, authFields, optional }) => {
    const entries = await Promise.all(
      authFields.map(async (field): Promise<[string, OCRAuthValue]> => {
        const value = env[field];
        if (value?.trim() && value !== AuthType.USER_PROVIDED) {
          return [field, { value, source: 'deployment' }];
        }
        try {
          const saved = await getUserPluginAuthValue(userId, field, true);
          return [field, { value: saved || undefined, source: 'user' }];
        } catch (error) {
          if (
            optional?.has(field) &&
            error instanceof Error &&
            'code' in error &&
            error.code === 'PLUGIN_AUTH_NOT_FOUND'
          ) {
            return [field, { source: 'user' }];
          }
          throw error;
        }
      }),
    );
    const baseURL = env.OCR_BASEURL?.trim();
    return {
      values: Object.fromEntries(entries),
      trustedBaseURL: baseURL && baseURL !== AuthType.USER_PROVIDED ? baseURL : undefined,
    };
  };
}
