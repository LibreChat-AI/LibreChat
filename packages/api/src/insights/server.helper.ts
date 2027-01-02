import express from 'express';
import mongoose from 'mongoose';
import { createMethods, createModels, tenantStorage } from '@librechat/data-schemas';
import type { AllMethods, AppConfig } from '@librechat/data-schemas';
import type { InsightsAccessUser } from './access';
import { createInsightsHandler, createInsightsConversationsHandler } from './handlers';
import { createInsightsAccessResolver } from './access';
import { createUsageHandler } from './usage';

export function insightsDeps(enabled: boolean): AllMethods & {
  isInsightsEnabled: () => boolean;
  resolveAccess: ReturnType<typeof createInsightsAccessResolver>;
} {
  const db = createMethods(mongoose);
  const isInsightsEnabled = () => enabled;
  const resolveAccess = createInsightsAccessResolver({
    ...db,
    isInsightsEnabled,
    getAgents: async (filter, select) => mongoose.models.Agent.find(filter, select).lean().exec(),
  });
  return { ...db, isInsightsEnabled, resolveAccess };
}

export function usageServer(
  user: InsightsAccessUser,
  settings = { usageStats: true },
  mcpConfig?: AppConfig['mcpConfig'],
) {
  const deps = insightsDeps(true);
  const app = express();
  const route = (path: string, handler: ReturnType<typeof createUsageHandler>) =>
    app.get(path, (req, res) =>
      tenantStorage.run({ tenantId: user.tenantId }, () =>
        handler(
          Object.assign(req, {
            user,
            config: { interfaceConfig: settings, mcpConfig },
          }) as Parameters<typeof handler>[0],
          res,
        ),
      ),
    );
  route('/dashboard', createInsightsHandler(deps));
  route('/conversations', createInsightsConversationsHandler(deps));
  route('/:view', createUsageHandler(deps));
  return app;
}

export async function record(userId: string) {
  await createMethods(mongoose).recordItemUsage({
    userId,
    tenantId: 'one',
    kind: 'agent',
    itemId: 'agent_a',
    secret: 'test',
  });
}

if (require.main === module) {
  const [uri, id] = process.argv.slice(2);
  void mongoose.connect(uri).then(async () => {
    createModels(mongoose);
    await record(id);
    const server = usageServer({ id, tenantId: 'one', role: 'USER' }).listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address !== 'string') process.send?.(address.port);
    });
    process.once('disconnect', () => server.close(() => void mongoose.disconnect()));
  });
}
