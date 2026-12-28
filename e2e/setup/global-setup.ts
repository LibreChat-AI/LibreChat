import { FullConfig } from '@playwright/test';
import { prepareAuthIndexes } from './indexes';
import { waitForReadiness } from './readiness';
import authenticate from './authenticate';
import { getE2EUser } from './user';
import { getMongoUri } from './env';

async function globalSetup(config: FullConfig) {
  await waitForReadiness(config);
  await prepareAuthIndexes(getMongoUri());
  await authenticate(config, getE2EUser());
}

export default globalSetup;
