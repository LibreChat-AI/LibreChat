import { onStandalone } from './standalone.mts';
import { delegatedCases } from './delegated.mts';

onStandalone(delegatedCases, { delegated: true });
