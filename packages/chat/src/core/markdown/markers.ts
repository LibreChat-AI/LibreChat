import { withoutResourceMarkers, withoutUnfinishedMarker } from './resources';
import { withoutCitations, withoutUnfinishedCitation } from './citations';
import { outsideLiterals } from './literals';

/**
 * A reply's markdown as one line of plain text can show it: without the markers that a reply draws
 * as sources or resources. Markers in code stay, as the reply shows them.
 */
export function withoutMarkers(text: string): string {
  return outsideLiterals(withoutResourceMarkers(text), withoutCitations);
}

/** The same for text that is still arriving, which can end in the start of a marker. */
export function withoutArrivingMarkers(text: string): string {
  return withoutMarkers(withoutUnfinishedMarker(withoutUnfinishedCitation(text)));
}
