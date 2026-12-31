import { useState } from 'react';

/** For the tooltip of an arrow that moves its own card. The arrow keeps the focus and may pass under
 *  a pointer at rest, so the hint stays away from the press until the arrow is reached anew. */
export default function useMoveHint(): {
  enabled: boolean;
  onClickCapture: () => void;
  onBlur: () => void;
  onMouseLeave: () => void;
} {
  const [pressed, setPressed] = useState(false);
  const again = () => setPressed(false);
  return {
    enabled: !pressed,
    onClickCapture: () => setPressed(true),
    onBlur: again,
    onMouseLeave: again,
  };
}
