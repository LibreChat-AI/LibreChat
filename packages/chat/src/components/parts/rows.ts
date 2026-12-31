/**
 * The vertical box of a live tool row: a 20px line with 6px margins above and
 * below, shared by every call card header and by the streaming cursor a
 * collapsed phase card renders beneath itself. The two trade places on every
 * absorb → next-call cycle of a run, so they must occupy the same height or
 * everything under the card moves on each swap.
 */
export const TOOL_ROW_CLASSES = 'relative my-1.5 flex h-5 shrink-0 items-center gap-2.5';

/**
 * At md and up, MessageNav lays its rail over the inline end of the message
 * list, and its 68px box (4.25rem, set 0.5rem in from the list's edge) takes
 * every click there. `MessagesView` marks the list it lays a rail over with
 * `data-message-nav`, and a control at the end of a block keeps clear of the
 * box only where the box reaches it. `pad` moves the content of a row or box
 * that ends in a control; `edge` moves a box, or a control pinned with
 * absolute positioning, on top of its own offset. Only controls move: the
 * text of a row and a user bubble stay at the column's end, level with the
 * rows around them.
 *
 * A centered column of width `cap` leaves `(list - gutter - cap) / 2` beside
 * it and the box reaches 4.75rem in, so the two meet when the list is narrower
 * than `cap` plus 9rem (twice the reach, less the 0.5rem scrollbar gutter).
 * Each row kind has its own cap, set in `getMessageRowWidthClass`: 3xl at md
 * and 4xl from xl for the default column, 58rem and 70rem for a row of
 * parallel lanes (`nav-lanes`), and none in full-width chat (`nav-full`),
 * where a row meets the rail at every width. `@max-[...]` reads the chat
 * column the host declares as a size container, the one the composer's `cqw`
 * reads, so a sidebar or a side panel that narrows the column turns the
 * clearance on. Parallel lanes stand side by side from md up, so only the last
 * one (`data-fold-column`) meets the rail and the lanes before it keep their
 * full width.
 */
export const NAV_CLEARANCE: { readonly pad: string; readonly edge: string } = {
  pad: [
    'md:max-xl:in-[[data-message-nav]]:not-in-[[data-fold-column]:not(:last-child)]:@max-[57rem]:pe-17',
    'xl:in-[[data-message-nav]]:not-in-[[data-fold-column]:not(:last-child)]:@max-[65rem]:pe-17',
    'md:max-xl:in-[[data-message-nav]_.nav-lanes]:not-in-[[data-fold-column]:not(:last-child)]:@max-[67rem]:pe-17',
    'xl:in-[[data-message-nav]_.nav-lanes]:not-in-[[data-fold-column]:not(:last-child)]:@max-[79rem]:pe-17',
    'md:in-[[data-message-nav]_.nav-full]:not-in-[[data-fold-column]:not(:last-child)]:pe-17',
  ].join(' '),
  edge: [
    'md:max-xl:in-[[data-message-nav]]:not-in-[[data-fold-column]:not(:last-child)]:@max-[57rem]:me-17',
    'xl:in-[[data-message-nav]]:not-in-[[data-fold-column]:not(:last-child)]:@max-[65rem]:me-17',
    'md:max-xl:in-[[data-message-nav]_.nav-lanes]:not-in-[[data-fold-column]:not(:last-child)]:@max-[67rem]:me-17',
    'xl:in-[[data-message-nav]_.nav-lanes]:not-in-[[data-fold-column]:not(:last-child)]:@max-[79rem]:me-17',
    'md:in-[[data-message-nav]_.nav-full]:not-in-[[data-fold-column]:not(:last-child)]:me-17',
  ].join(' '),
};

/**
 * Where a question waits in the chat, the rail gives way and not the question: its controls would
 * move whenever the column gets narrower, and they are what the reader came for. At the same widths
 * as `NAV_CLEARANCE`. The rail lies over the chat, so nothing moves when it goes.
 */
export const NAV_YIELD: string = [
  'md:max-xl:@max-[57rem]:invisible',
  'xl:@max-[65rem]:invisible',
  'md:max-xl:in-[[data-message-nav]:has(.nav-lanes)]:@max-[67rem]:invisible',
  'xl:in-[[data-message-nav]:has(.nav-lanes)]:@max-[79rem]:invisible',
  'md:in-[[data-message-nav]:has(.nav-full)]:invisible',
].join(' ');

/** The absolutely positioned line inside a tool row, shared by every progress header. */
export const PROGRESS_TEXT_WRAPPER =
  'progress-text-wrapper text-text-secondary relative -mt-[0.046875rem] h-5 w-full leading-5';

/** Caps that line at the message column while leaving the focus ring visible. */
export const PROGRESS_TEXT_CONTENT: string = `progress-text-content absolute top-0 right-0 left-0 max-w-full overflow-visible whitespace-nowrap ${NAV_CLEARANCE.pad}`;

/**
 * Grid collapse for a disclosure panel. The rules live in `parts.css`; the
 * rows, opacity and transition are the `--expand-*` custom properties
 * `useExpandCollapse` already computes.
 */
export const DISCLOSURE_COLLAPSE = 'disclosure-collapse';

/** An artifact row's own end padding plus the rail clearance. */
export const ARTIFACT_ROW_NAV_SPACING: string = `pe-3 ${NAV_CLEARANCE.pad}`;

/** Behavior hook for header glyphs, independent of their layout. */
export const FOLD_GLYPH_CLASS = 'fold-glyph';

/**
 * The leading glyph slot of a row: 24px wide, the width of the message
 * header's avatar, and the row's own 20px tall. A 16px tool icon, the 14px
 * phase check and the 12px cursor dot all center in it, so every row's glyph
 * sits on the avatar's axis, and with the row's 8px gap every row's text
 * starts where the header's name does. `min-w` rather than `w`, so a stacked
 * icon strip can run wider without overlapping its label; never taller than
 * `TOOL_ROW_CLASSES`, whose `ProgressText` content is absolutely positioned
 * and would carry a taller slot 2px below the row's center. `fold-glyph` is a
 * hook, not a style: see `FOLD_GLYPH_SELECTOR`.
 */
export const ROW_GLYPH_SLOT: string = `${FOLD_GLYPH_CLASS} flex h-5 min-w-6 shrink-0 items-center justify-center`;

/** Shared by normal row slots and custom header glyphs. */
export const FOLD_GLYPH_SELECTOR: string = `.${FOLD_GLYPH_CLASS}`;

/**
 * The panel under an open header: its rows step in by one glyph slot and a
 * hairline (`FoldRail`) hangs from the header's glyph down their left, so what
 * is under the header reads as under it. Carried by the panel's clipping
 * wrapper, the one `overflow-hidden` element the fold animation needs: the
 * inset then lies INSIDE the clip, which is what lets a failed row's stripe,
 * drawn 12px left of the row, show at all. The rail is absolutely positioned
 * in that inset, out of flow, so the height animation is untouched.
 */
export const FOLD_RAIL_CLASSES = 'relative ps-6';

/**
 * A copy action laid over its pane (`group/copy`) instead of beside it, so it
 * takes no width from the content. Hidden until the pane is hovered or the
 * action holds keyboard focus; any touchscreen, even beside a trackpad, always sees it.
 */
export const PANE_COPY_REVEAL =
  'no-touch:opacity-0 no-touch:focus-visible:opacity-100 no-touch:group-hover/copy:opacity-100';

/** Reserve the arrow's space even when a pointer has yet to reach the row. */
export const FOLD_ARROW =
  'invisible group-hover/disclosure:visible group-focus-visible/disclosure:visible group-aria-expanded/disclosure:visible touch:visible';
