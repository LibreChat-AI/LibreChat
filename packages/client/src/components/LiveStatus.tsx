import { useEffect, useState } from 'react';
import type { JSX } from 'react';

export interface LiveStatusProps {
  /** What to say. An empty message draws nothing. */
  message: string;
  /** Says an unchanged message again when this changes, such as a new search with as many results. */
  resetKey?: string;
  /** How long, in milliseconds, the message has to hold before it is said. */
  delay?: number;
}

function Region({ message, resetKey, delay = 100 }: LiveStatusProps) {
  /** The region is drawn empty and filled afterwards, because a screen reader watches a live region
   *  for changes and stays quiet about one that arrives with its text already in it. */
  const [spoken, setSpoken] = useState('');
  useEffect(() => {
    setSpoken('');
    const timer = window.setTimeout(() => setSpoken(message), delay);
    return () => window.clearTimeout(timer);
  }, [message, resetKey, delay]);

  return (
    <span role="status" className="sr-only">
      {spoken}
    </span>
  );
}

/** A status for screen readers only, such as loading, saving or how many results a search left. */
export default function LiveStatus(props: LiveStatusProps): JSX.Element | null {
  return props.message === '' ? null : <Region {...props} />;
}
