import { onStandalone } from './standalone.mts';
import { workerCases } from './worker.mts';

onStandalone(workerCases, { limited: true, filtered: true });
