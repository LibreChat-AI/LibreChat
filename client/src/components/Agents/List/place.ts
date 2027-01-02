import { useRef, useState, useEffect } from 'react';
import { atom, useStore } from 'jotai';
import type { MutableRefObject } from 'react';
import type { Place } from './types';

/** One slot is enough: only the list that an entry was opened from is come back to. */
const keptAtom = atom<{ address: string; place: Place } | null>(null);

/** The place in a list whose page goes away when an entry opens. It is kept only for the way back:
 *  the same address, reached any other way or later, starts at the top. */
export default function usePlace(address: string) {
  const store = useStore();
  const [place] = useState((): MutableRefObject<Place> => {
    const kept = store.get(keptAtom);
    return { current: kept?.address === address ? kept.place : { offset: 0 } };
  });
  const latest = useRef(address);
  latest.current = address;
  useEffect(() => {
    store.set(keptAtom, null);
    const keep = ({ current }: MutableRefObject<Place>) =>
      current.opened != null && store.set(keptAtom, { address: latest.current, place: current });
    return () => void keep(place);
  }, [store, place]);
  return place;
}
