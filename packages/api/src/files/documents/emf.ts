import { convertMetafileToSvg } from 'emf-converter';
import type { MetafileConverter } from './metafiles';

/** Default `emf-converter` adapter implementing {@link MetafileConverter}. */
export const emfMetafileConverter: MetafileConverter = {
  toSvg: (bytes, options) => convertMetafileToSvg(bytes, options),
};
