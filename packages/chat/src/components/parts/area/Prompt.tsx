import TextareaAutosize from 'react-textarea-autosize';
import {
  cn,
  Alert,
  Button,
  useLocalize,
  FIELD_OWN_FOCUS,
  composerSurfaceShadow,
  composerSurfaceClasses,
  composerSurfaceOutline,
} from '@librechat/client';
import type { ReactElement } from 'react';
import SendButton from '../../composer/SendButton';
import StopButton from '../../composer/StopButton';
import { TOOLTIP_Z_INDEX } from './Corner';

const noop = () => undefined;

/** Where the change is described and sent, with the one line that goes under it. */
export default function Prompt({
  text,
  onText,
  onSend,
  onStop,
  working,
  failure,
  retry,
  ready,
  note,
}: {
  text: string;
  onText: (text: string) => void;
  onSend: () => void;
  onStop: () => void;
  working: boolean;
  /** Why the last attempt produced no picture. */
  failure?: string;
  /** Whether trying that attempt again could end differently. */
  retry: boolean;
  /** Whether an area is drawn and nothing stands in the way of sending it. */
  ready: boolean;
  note?: string;
}): ReactElement {
  const localize = useLocalize();
  const label = localize('com_ui_area_change_label');
  const canSend = ready && text.trim().length > 0;

  let action = <SendButton disabled={!ready} text={text} tooltipZIndex={TOOLTIP_Z_INDEX} />;
  if (working) {
    action = <StopButton stop={onStop} setShowStopButton={noop} tooltipZIndex={TOOLTIP_Z_INDEX} />;
  } else if (retry) {
    action = (
      <Button type="submit" disabled={!canSend}>
        {localize('com_ui_retry')}
      </Button>
    );
  }

  return (
    <form
      className="mx-auto flex w-full max-w-xl flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSend && !working) {
          onSend();
        }
      }}
    >
      {/* The composer's own surface, lifting on focus. */}
      <div
        className={cn(
          'rounded-theme-composer touch:p-1.25 flex items-end gap-2 p-2.25',
          composerSurfaceClasses(),
          composerSurfaceShadow.within,
          composerSurfaceOutline,
        )}
      >
        <TextareaAutosize
          aria-label={label}
          placeholder={label}
          value={text}
          readOnly={working}
          minRows={1}
          maxRows={4}
          onChange={(event) => onText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
          className={cn(
            FIELD_OWN_FOCUS,
            'text-text-primary placeholder:text-text-secondary read-only:text-text-secondary touch:px-3 my-auto min-w-0 flex-1 resize-none bg-transparent px-2 text-base outline-hidden',
          )}
        />
        {action}
      </div>
      {failure != null && <Alert variant="error">{failure}</Alert>}
      {note != null && <p className="text-text-secondary text-center text-sm">{note}</p>}
    </form>
  );
}
