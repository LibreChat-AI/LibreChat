export interface MusicSegment {
  from: number;
  frames: number;
  fadeIn: number;
  fadeOut: number;
}
export const CROSSFADE_FRAMES: number;
export function musicSegments(trackFrames: number, totalFrames: number, crossFrames?: number): MusicSegment[];
export function segmentGain(local: number, segment: MusicSegment): number;
