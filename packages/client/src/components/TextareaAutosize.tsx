import {
  forwardRef,
  RefAttributes,
  ForwardRefExoticComponent,
  useLayoutEffect,
  useState,
} from 'react';
import ReactTextareaAutosize from 'react-textarea-autosize';
import type { TextareaAutosizeProps } from 'react-textarea-autosize';
import type { FocusOutline } from './Focus';
import { fieldBase, fieldFlush, fieldInvalid, fieldEmbedded, FIELD_OWN_FOCUS } from './Field';
import { cn, disabledFillClasses } from '~/utils';
import { focusOutlineVariants } from './Focus';
import './Field.css';

/** A rounded editor box of its own, such as a prompt or message editor. */
const framed = `${FIELD_OWN_FOCUS} rounded-xl border border-border-medium bg-transparent px-3 py-theme-field-y text-text-primary placeholder:text-text-secondary focus-visible:ring-2 focus-visible:ring-focus-control`;

/** A compact filled field inside a card: light border, chat surface, small type. */
const filled = `rounded-lg border border-border-light bg-surface-chat px-3 py-2 text-sm text-text-primary placeholder:text-text-secondary focus-visible:ring-2 focus-visible:ring-text-primary disabled:cursor-not-allowed disabled:opacity-50 ${disabledFillClasses}`;

/** The form field on the secondary surface, the fill a settings panel's inputs take, so a
 *  textarea set among them reads as one of the set. */
const fieldFilled = `${fieldBase} bg-surface-secondary`;

/** The chat composer's draft: no frame of its own (the composer surface draws it), the composer
 *  type scale, and a max height that eases as the draft collapses. `data-listening` hides the
 *  caret and placeholder while dictation stands in for them; `data-locked` stops selection. */
const composer =
  'composer-text m-0 w-full resize-none overflow-y-auto bg-transparent px-5 py-3.25 md:py-3.5 placeholder:text-text-tertiary scrollbar-hover focus:outline-hidden focus:ring-0 focus:ring-offset-0 transition-[max-height] duration-200 motion-reduce:transition-none disabled:cursor-not-allowed data-listening:caret-transparent data-listening:placeholder:text-transparent data-locked:select-none';

/** A short text typed in a floating card, which draws the frame. The type is large enough on a
 *  phone that focusing it does not zoom the page. */
const note = `${FIELD_OWN_FOCUS} ${fieldFlush} resize-none px-1 py-2 text-base text-text-primary placeholder:text-text-tertiary md:text-sm`;

/** A message being edited in place: the message's own type (`message-editor-text`, from the prose
 *  stylesheet) in a rounded box on the tertiary surface. */
const message = `message-editor-text rounded-lg border border-border-medium bg-surface-tertiary-alt px-3 py-2 text-text-primary disabled:opacity-50 ${disabledFillClasses}`;

/** The control is bare by default and the caller draws it. `field` is a form field like `Textarea`,
 *  with its outline and focus ring, that grows with its text, `field-filled` is that field on
 *  the secondary surface, as a settings panel's inputs draw it, and `field-tray` is `field` set on a
 *  tray's secondary fill. `field-code` is that field in the size of the code it stands in for, with
 *  6px around the text. `framed` is the bordered, rounded
 *  editor box, `flush` draws no border or ring because the surrounding frame owns the indicator,
 *  `note` is a short text in a floating card, `embedded` fills a list or popover row edge to edge,
 *  `message` is a message edited in place, and `composer` is the chat draft. */
const AUTOSIZE_VARIANTS: Record<
  | 'default'
  | 'field'
  | 'field-filled'
  | 'field-tray'
  | 'field-code'
  | 'framed'
  | 'filled'
  | 'flush'
  | 'note'
  | 'embedded'
  | 'message'
  | 'composer',
  string
> = {
  default: '',
  field: fieldBase,
  'field-filled': fieldFilled,
  /* The stock dark palette draws `border-control` in the tray's own secondary fill; `border-medium`
   * stays visible there, and high contrast palettes hold it to 3:1 on that fill too. */
  'field-tray': `${fieldBase} border-border-medium`,
  'field-code': `${fieldBase} border-border-medium min-h-0 rounded-lg px-1.75 py-1.25 text-xs leading-5`,
  framed,
  filled,
  flush: `${FIELD_OWN_FOCUS} ${fieldFlush}`,
  note,
  embedded: fieldEmbedded,
  message,
  composer: `${FIELD_OWN_FOCUS} ${composer}`,
};

type BaseTextareaAutosizeProps = Omit<TextareaAutosizeProps, 'aria-label' | 'aria-labelledby'> & {
  focusOutline?: FocusOutline;
  variant?: keyof typeof AUTOSIZE_VARIANTS;
};

export type TextareaAutosizePropsWithAria =
  | (BaseTextareaAutosizeProps & {
      'aria-label': string;
      'aria-labelledby'?: never;
    })
  | (BaseTextareaAutosizeProps & {
      'aria-labelledby': string;
      'aria-label'?: never;
    });

export const TextareaAutosize: ForwardRefExoticComponent<
  TextareaAutosizePropsWithAria & RefAttributes<HTMLTextAreaElement>
> = forwardRef<HTMLTextAreaElement, TextareaAutosizePropsWithAria>(
  ({ focusOutline, variant = 'default', className, dir = 'auto', ...props }, ref) => {
    const [, setIsRerendered] = useState(false);
    useLayoutEffect(() => setIsRerendered(true), []);
    return (
      <ReactTextareaAutosize
        dir={dir}
        {...props}
        className={
          cn(
            focusOutlineVariants({ focusOutline }),
            fieldInvalid,
            AUTOSIZE_VARIANTS[variant],
            className,
          ) || undefined
        }
        ref={ref}
      />
    );
  },
);
