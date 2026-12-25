import { protectedSearchPoolSchema } from 'librechat-data-provider';
import type { AppConfig, PostgresDatabase, PostgresOptions } from '@librechat/data-schemas';
import { registerShutdownTask } from '../app/shutdown';
import { startProtectedSearchHost } from './host';
import { protectedSearchKey } from './route';

type HostOptions = Omit<Parameters<typeof startProtectedSearchHost>[0], 'config' | 'open'>;

export async function mountProtectedSearch(
  app: { locals: Record<string, unknown> },
  config: { config?: AppConfig['config'] } | undefined,
  options: HostOptions,
  createDatabase: (options: PostgresOptions) => PostgresDatabase,
  connectionString?: string,
): Promise<void> {
  const search = config?.config?.protectedSearch;
  const host = await startProtectedSearchHost({
    ...options,
    config: search,
    open: () =>
      connectionString
        ? createDatabase({
            connectionString,
            ...protectedSearchPoolSchema.parse(search?.pool ?? {}),
          })
        : undefined,
  });
  if (!host) return;
  if (search?.enabled === true) app.locals[protectedSearchKey] = host;
  registerShutdownTask('protected search', () => host.close());
}
