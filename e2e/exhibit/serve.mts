import { startExhibitServer } from './server.mts';

const { url } = await startExhibitServer({
  port: Number(process.env.EXHIBIT_PORT ?? 4280),
  panel: true,
});
console.log(`Artifacts: ${url}\nPanel:     ${url}/panel/`);
