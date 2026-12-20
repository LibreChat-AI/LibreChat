import { backgroundCases } from './background.mts';
import { setup } from './harness.mts';

backgroundCases(setup({ replicated: true }));
