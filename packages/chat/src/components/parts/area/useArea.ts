import type { ImageArea } from '../../../react/area';
import { useMessagePartsHost } from '../../../react/host';

const useNoImageArea = (): ImageArea | null => null;

/** What the app says about editing an area of one picture. */
export function useImageAreaOf(fileId: string, sentId: string | null): ImageArea | null {
  const { useImageArea = useNoImageArea } = useMessagePartsHost();
  return useImageArea(fileId, sentId);
}
