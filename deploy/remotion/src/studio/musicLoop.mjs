// Plans how a music track covers a clip. A clip no longer than the track plays it once (the
// clip's own end fade handles the tail). A longer clip repeats the track with a crossfade
// between repeats instead of a hard loop.

export const CROSSFADE_FRAMES = 30;

/**
 * Segments covering `totalFrames`: `from` is the clip frame where a copy starts, `frames` how long
 * it plays, `fadeIn` / `fadeOut` the crossfade lengths at its ends (0 for none).
 * An unknown track length (0) plays one copy for the whole clip.
 */
export function musicSegments(trackFrames, totalFrames, crossFrames = CROSSFADE_FRAMES) {
  const total = Math.max(0, Math.floor(totalFrames));
  const track = Math.floor(trackFrames);
  if (total === 0) return [];
  if (!(track > 0) || total <= track) return [{ from: 0, frames: total, fadeIn: 0, fadeOut: 0 }];
  const cross = Math.max(0, Math.min(Math.floor(crossFrames), Math.floor(track / 3)));
  const step = track - cross;
  const segments = [];
  for (let from = 0; from < total; from += step) {
    const last = from + track >= total;
    segments.push({
      from,
      frames: last ? total - from : track,
      fadeIn: from === 0 ? 0 : cross,
      fadeOut: last ? 0 : cross,
    });
    if (last) break;
  }
  return segments;
}

/** Gain 0 to 1 of one segment at `local` frames from its own start. */
export function segmentGain(local, segment) {
  let gain = 1;
  if (segment.fadeIn > 0) gain *= Math.min(1, Math.max(0, local / segment.fadeIn));
  if (segment.fadeOut > 0) {
    gain *= Math.min(1, Math.max(0, (segment.frames - local) / segment.fadeOut));
  }
  return gain;
}
