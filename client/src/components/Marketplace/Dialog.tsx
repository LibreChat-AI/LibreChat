import {
  Button,
  OGDialogClose,
  OGDialogTitle,
  OGDialogHeader,
  OGDialogFooter,
  OGDialogContent,
  OGDialogDescription,
  Separator,
} from '@librechat/client';
import type { Ref, ReactNode, ComponentProps } from 'react';
import { useLocalize } from '~/hooks';

type ContentProps = ComponentProps<typeof OGDialogContent>;

/** What counts as a field for the first focus: text entry and pickers, never a hint trigger. */
const FIELDS =
  'input:not([type=hidden]):not([disabled]), textarea:not([disabled]), [role=combobox]';

/**
 * The one layout every Marketplace dialog shares, built from the dialog primitives so a phone
 * shows the desktop dialog rather than a different one: the title and its metadata line stay
 * start-aligned, and the actions stay one row at every width, never full-width bars stacked
 * against each other. The row reads left to right: secondary and removing actions first, then
 * Cancel, then the confirming action last, all at the same button size with the design system's
 * gap; when the width runs out the groups wrap, still right-aligned.
 *
 * Focus opens on the first field, or the dialog itself, never on an info trigger.
 *
 * `width` picks the dialog's measure: `confirm` for a short question, `form` for fields,
 * `reader` for content to read. `scroll` gives long content one scrolling middle while the title
 * and the actions stay in view.
 */
export default function Dialog({
  title,
  description,
  main,
  leftButtons,
  buttons,
  selection,
  width = 'form',
  scroll = false,
  scrollRef,
  showCloseButton = false,
  showCancelButton = true,
  cancelDisabled = false,
  onOpenAutoFocus,
}: {
  title: string;
  /** The metadata line under the title. */
  description?: string;
  main?: ReactNode;
  /** Secondary and removing actions, at the start of the row. */
  leftButtons?: ReactNode;
  /** Actions between Cancel and the confirming one, such as Back. */
  buttons?: ReactNode;
  /** The confirming action, last in the row. */
  selection?: ReactNode;
  width?: 'confirm' | 'form' | 'reader';
  scroll?: boolean;
  /** The scrolling middle, for a caller that restores its position. */
  scrollRef?: Ref<HTMLDivElement>;
  showCloseButton?: boolean;
  showCancelButton?: boolean;
  cancelDisabled?: boolean;
  onOpenAutoFocus?: ContentProps['onOpenAutoFocus'];
}) {
  const localize = useLocalize();
  /** Focus lands on the first field, or on the dialog itself when it has none. Left to the
   *  default, it would land on the first focusable control, which in these dialogs is often an
   *  info trigger: its hover card would open over the content as the dialog appears. */
  const focus: ContentProps['onOpenAutoFocus'] =
    onOpenAutoFocus ??
    ((event) => {
      event.preventDefault();
      const content = event.currentTarget as HTMLElement | null;
      const field = content?.querySelector<HTMLElement>(FIELDS);
      (field ?? content)?.focus();
    });
  const header = (
    /* Clear of the close button, so a long title wraps before it rather than under it. */
    <OGDialogHeader className={showCloseButton ? 'pe-10' : undefined}>
      <OGDialogTitle className="text-start break-words">{title}</OGDialogTitle>
      {description != null && (
        <OGDialogDescription className="text-start text-xs tabular-nums">
          {description}
        </OGDialogDescription>
      )}
    </OGDialogHeader>
  );
  const footer = (
    <OGDialogFooter className="flex-row flex-wrap items-center justify-end gap-2 sm:space-x-0">
      {leftButtons != null && (
        <div className="me-auto flex flex-wrap items-center gap-2">{leftButtons}</div>
      )}
      {/* One group, so the dismissal and the confirming action move together when the row
          wraps instead of leaving the confirming action alone on a line of its own. */}
      <div className="ms-auto flex flex-wrap items-center justify-end gap-2">
        {showCancelButton && (
          <OGDialogClose asChild>
            <Button variant="outline" disabled={cancelDisabled}>
              {localize('com_ui_cancel')}
            </Button>
          </OGDialogClose>
        )}
        {buttons}
        {selection}
      </div>
    </OGDialogFooter>
  );
  const shared = { showCloseButton, onOpenAutoFocus: focus };

  if (scroll) {
    return (
      <OGDialogContent {...shared} className="flex w-11/12 max-w-2xl flex-col">
        {header}
        <div ref={scrollRef} className="min-h-0 overflow-y-auto pe-1">
          {main}
        </div>
        {/* Marks where the scrolling content ends and the actions begin. */}
        <Separator />
        {footer}
      </OGDialogContent>
    );
  }
  if (width === 'confirm') {
    return (
      <OGDialogContent {...shared} className="w-11/12 max-w-md">
        {header}
        <div>{main}</div>
        {footer}
      </OGDialogContent>
    );
  }
  return (
    <OGDialogContent
      {...shared}
      className={width === 'reader' ? 'w-11/12 max-w-2xl' : 'w-11/12 max-w-lg'}
    >
      {header}
      <div>{main}</div>
      {footer}
    </OGDialogContent>
  );
}
