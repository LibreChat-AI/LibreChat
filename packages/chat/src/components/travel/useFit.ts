import { useLayoutEffect, useReducer } from 'react';
import { LANDED } from '../../react/travel';
import { PLACED } from './Traveller';

/** Draws a card once more when it has another place: a field in it that sizes itself was measured in
 *  the one before, or on the way, where its lines have another length. */
export default function useFit(): void {
  const [, draw] = useReducer((count: number) => count + 1, 0);
  useLayoutEffect(() => {
    document.addEventListener(PLACED, draw);
    document.addEventListener(LANDED, draw);
    return () => {
      document.removeEventListener(PLACED, draw);
      document.removeEventListener(LANDED, draw);
    };
  }, []);
}
