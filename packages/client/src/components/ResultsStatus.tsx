import type { JSX } from 'react';
import { useLocalize } from '~/hooks';
import LiveStatus from './LiveStatus';

export interface ResultsStatusProps {
  /** What was typed. Nothing is said while it is empty. */
  query: string;
  /** How many entries the search left. Leave undefined while the results are still loading. */
  count?: number;
  /** `count` is only what has loaded so far, with more pages to come. */
  hasMore?: boolean;
}

/** Tells a screen reader how many results a search left, once typing settles. */
export default function ResultsStatus({
  query,
  count,
  hasMore = false,
}: ResultsStatusProps): JSX.Element {
  const localize = useLocalize();
  let message = '';
  if (query !== '' && count !== undefined) {
    let key = count === 1 ? 'com_ui_result_found' : 'com_ui_results_found';
    if (hasMore) {
      key = 'com_ui_results_found_more';
    }
    message = localize(key, { count });
  }
  return <LiveStatus message={message} resetKey={query} delay={500} />;
}
