/**
 * Lightweight card-origin transition helpers for the Marketplace detail dialog.
 *
 * Instead of running Framer Motion `layoutId` projections across virtualized cards
 * or measuring individual description words, the dialog animates on the compositor
 * (`transform` and `opacity`) with a small clamped offset toward the source card.
 * Text and action controls stay unclipped, undistorted, and interactive through
 * open, close, mid-motion reversal, resize, and reduced motion.
 */

export interface MorphOffset {
  x: number;
  y: number;
}

export const MORPH_OPEN_MS = 200;
export const MORPH_CLOSE_MS = 150;
export const ZERO_MORPH_OFFSET: MorphOffset = { x: 0, y: 0 };

const MAX_OFFSET_X = 28;
const MAX_OFFSET_Y = 20;
const OFFSET_RATIO = 0.12;

const clamp = (value: number, limit: number): number => Math.max(-limit, Math.min(limit, value));

/**
 * Computes a small clamped directional offset pointing toward the originating card.
 * Read once on user open/close interaction (never inside a per-frame layout loop);
 * returns zero when the card is detached or scrolled outside the viewport.
 */
export const computeCardOffset = (element: HTMLElement | null): MorphOffset => {
  if (element == null || !element.isConnected || typeof window === 'undefined') {
    return ZERO_MORPH_OFFSET;
  }

  const rect = element.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) {
    return ZERO_MORPH_OFFSET;
  }

  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  if (rect.right < 0 || rect.left > viewportWidth || rect.bottom < 0 || rect.top > viewportHeight) {
    return ZERO_MORPH_OFFSET;
  }

  const cardCenterX = rect.left + rect.width / 2;
  const cardCenterY = rect.top + rect.height / 2;
  return {
    x: Math.round(clamp((cardCenterX - viewportWidth / 2) * OFFSET_RATIO, MAX_OFFSET_X)),
    y: Math.round(clamp((cardCenterY - viewportHeight / 2) * OFFSET_RATIO, MAX_OFFSET_Y)),
  };
};
