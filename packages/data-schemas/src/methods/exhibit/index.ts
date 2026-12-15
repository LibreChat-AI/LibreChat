import type { ExhibitPublishMethods } from './publish';
import type { ExhibitReadMethods } from './read';
import { createExhibitPublishMethods } from './publish';
import { createExhibitReadMethods } from './read';

export interface ExhibitMethods extends ExhibitReadMethods, ExhibitPublishMethods {}

export function createExhibitMethods(mongoose: typeof import('mongoose')): ExhibitMethods {
  const reads = createExhibitReadMethods(mongoose);
  return { ...reads, ...createExhibitPublishMethods(mongoose, reads) };
}
