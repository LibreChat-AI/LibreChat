import { startExhibitServer } from './server.mts';
import { fixtures } from './versions.mts';
import { liveFixtures } from './live.mts';

const { url } = await startExhibitServer({
  port: Number(process.env.EXHIBIT_PORT ?? 4280),
  panel: true,
  versions: { ...fixtures, ...liveFixtures },
});
console.log(`Artifacts: ${url}\nPanel:     ${url}/panel/`);
