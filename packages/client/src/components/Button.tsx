import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { ClassProp } from 'class-variance-authority/types';
import { cva, type VariantProps } from 'class-variance-authority';
import { disabledFillClasses, revealOnRowHoverClasses } from '~/utils/theme';
import { AlertTone } from './Alert';
import { cn } from '~/utils';

type ButtonVariantOptions =
  | ({
      variant?:
        | 'default'
        | 'link'
        | 'alert-action'
        | 'link-accent'
        | 'hyperlink'
        | 'submit'
        | 'outline'
        | 'outline-toggle'
        | 'outline-tray'
        | 'provider'
        | 'floating'
        | 'choice'
        | 'subtle'
        | 'destructive'
        | 'destructive-soft'
        | 'secondary'
        | 'ghost'
        | 'quiet'
        | 'message-action'
        | 'message-hover'
        | 'message-hover-reveal'
        | 'popover-option'
        | 'inline-link'
        | 'carousel-nav'
        | 'toolbar'
        | 'starter'
        | 'nav'
        | 'media'
        | 'row-action'
        | 'row-action-reveal'
        | 'section-header'
        | 'section-action'
        | 'section-add'
        | 'header-action'
        | 'panel-back'
        | 'inline-edit'
        | 'card'
        | 'meter'
        | 'activity-card'
        | 'fold-header'
        | 'disclosure'
        | 'disclosure-line'
        | 'disclosure-panel'
        | 'disclosure-search'
        | 'option'
        | 'text-action'
        | 'hint'
        | 'row-content'
        | 'chip-toggle'
        | 'pill-toggle'
        | 'composer-pill'
        | 'composer-trigger'
        | 'composer-tool'
        | 'hit-area'
        | 'field-import'
        | null
        | undefined;
      size?:
        | 'default'
        | 'dense'
        | 'compact'
        | 'compact-touch'
        | 'icon'
        | 'icon-inline'
        | 'icon-sm'
        | 'icon-button-sm'
        | 'icon-xs'
        | 'icon-touch'
        | 'icon-theme'
        | 'composer'
        | 'theme-xs'
        | 'xs'
        | 'sm'
        | 'sm-touch'
        | 'lg'
        | 'auth'
        | 'auth-action'
        | 'wide'
        | 'snug'
        | 'snug-xs'
        | 'bare'
        | 'bare-xs'
        | 'theme'
        | 'row'
        | 'nav-row'
        | 'tile'
        | 'stack'
        | null
        | undefined;
      shape?:
        | 'default'
        | 'soft'
        | 'auth-action'
        | 'theme'
        | 'round'
        | 'nested'
        | 'popover-inset'
        | 'split-start'
        | 'split-end'
        | null
        | undefined;
    } & ClassProp)
  | undefined;

/**
 * A button in the hover toolbar under a message (copy, edit, fork, rate): a small padded square in
 * the alt secondary ink. `data-hover-active` marks a button whose surface (the editor, the fork
 * popover, a rating) is open; it lights that button and holds the whole toolbar opaque until the
 * surface closes, so the pointer can leave the row without the actions vanishing from under it.
 * The marker is not the legacy `active` class, which other toolbar buttons carry at rest.
 * `hover-button` is the marker the app's narrow-screen stylesheet keeps visible.
 */
const messageHoverClasses =
  'hover-button size-auto rounded-lg p-1.5 transition-none text-text-secondary-alt hover:bg-surface-hover hover:active:bg-surface-pressed hover:text-text-primary focus-visible:ring-text-primary grouped-hover-active:opacity-100 data-[hover-active]:bg-surface-hover data-[hover-active]:text-text-primary popup-open:bg-surface-hover popup-open:text-text-primary theme-disabled:border-transparent theme-disabled:bg-transparent theme-disabled:hover:bg-transparent';

const buttonVariantRecipe = cva(
  [
    'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg text-sm font-theme-control ring-offset-surface-primary transition-colors duration-theme-fast focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-control focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50',
    disabledFillClasses,
  ],
  {
    variants: {
      variant: {
        default:
          'bg-button-primary text-text-inverted hover:bg-button-primary-hover hover:active:bg-surface-inverted-pressed popup-open:bg-button-primary-hover',
        destructive:
          'bg-surface-destructive text-text-on-status hover:bg-surface-destructive-hover popup-open:bg-surface-destructive-hover',
        /**
         * A destructive action offered inline, such as a row's delete or a revoke beside its
         * label. A theme whose `destructiveStyle` is `soft` tints it; the confirming button of a
         * destructive dialog stays `destructive`, the strongest action on screen.
         */
        'destructive-soft':
          'bg-surface-destructive text-text-on-status hover:bg-surface-destructive-hover popup-open:bg-surface-destructive-hover theme-destructive-soft:bg-surface-destructive/10 theme-destructive-soft:text-text-destructive theme-destructive-soft:hover:bg-surface-destructive/14 theme-destructive-soft:popup-open:bg-surface-destructive/14 theme-destructive-soft:hover:active:bg-surface-destructive/17',
        outline:
          'text-text-primary border border-border-light bg-transparent hover:bg-surface-hover hover:active:bg-surface-pressed hover:text-text-primary popup-open:bg-surface-hover popup-open:text-text-primary',
        /** A way into the sign-in flow (a passkey, an identity provider): an outlined row with the
         *  control border and a larger label than `outline`, so it matches the auth fields. */
        provider:
          'text-text-primary border border-border-control bg-transparent text-1sm font-medium hover:bg-surface-hover hover:active:bg-surface-pressed',
        /**
         * A control floating over scrolling content, such as the scroll-to-bottom chip. A theme that
         * draws no chrome outline gives it an opaque fill and a lift instead, so it never reads as a
         * bare glyph over the thread. Its own enter and exit own its visibility, and it is
         * disabled only while that runs, so being disabled never dims it on top of the fade.
         */
        floating:
          'disabled:opacity-100 border border-border-chrome bg-surface-chat/90 text-text-primary hover:bg-surface-hover hover:active:bg-surface-pressed popup-open:bg-surface-hover theme-chrome-quiet:bg-surface-chat theme-chrome-quiet:shadow-md theme-chrome-quiet:hover:bg-surface-hover theme-chrome-quiet:popup-open:bg-surface-hover theme-chrome-quiet:hover:active:bg-surface-pressed',
        /** An outlined filter whose pressed state stays visible between activations.
         *  When disabled in a `dim` theme, only the label and icon dim so the border stays
         *  consistent with neighboring toolbar controls (`FilterInput`, sibling buttons). */
        'outline-toggle':
          'text-text-primary border border-border-control bg-transparent transition-none hover:bg-surface-hover hover:active:bg-surface-pressed hover:text-text-primary popup-open:bg-surface-hover popup-open:text-text-primary aria-pressed:border-border-heavy aria-pressed:bg-surface-active-alt aria-pressed:hover:bg-surface-active-alt aria-pressed:popup-open:bg-surface-active-alt disabled:opacity-100 disabled:text-text-primary/50',
        /** `outline-toggle` set on a tray's secondary fill, such as an approval decision: the
         *  control outline matches that fill in dark themes, so this one takes the medium border. */
        'outline-tray':
          'text-text-primary border border-border-medium bg-transparent transition-none hover:bg-surface-hover hover:active:bg-surface-pressed hover:text-text-primary popup-open:bg-surface-hover popup-open:text-text-primary aria-pressed:border-border-heavy aria-pressed:bg-surface-active-alt aria-pressed:hover:bg-surface-active-alt aria-pressed:popup-open:bg-surface-active-alt disabled:opacity-100 disabled:text-text-primary/50',
        /**
         * A selectable answer inside a question card. `outline` is wrong here:
         * its `border-light` edge measures ~1.2:1 against the panel these sit
         * on, well under WCAG 1.4.11's 3:1 for a UI component boundary, so a
         * column of choices reads as flat text rather than as controls. Carries
         * its own fill so the answers are a different colour from the prompt,
         * and drops to `font-normal` so the question above stays the heading.
         */
        choice:
          'border border-border-xheavy bg-surface-tertiary font-normal text-text-primary hover:bg-surface-hover hover:active:bg-surface-pressed hover:text-text-primary',
        subtle:
          'border border-border-light bg-transparent text-text-primary hover:bg-surface-secondary popup-open:bg-surface-secondary focus-visible:ring-focus-control focus-visible:ring-offset-0',
        secondary:
          'bg-surface-secondary text-text-primary hover:bg-surface-hover hover:active:bg-surface-pressed popup-open:bg-surface-hover',
        ghost:
          'hover:bg-surface-hover hover:active:bg-surface-pressed hover:text-text-primary popup-open:bg-surface-hover popup-open:text-text-primary theme-disabled:border-transparent theme-disabled:bg-transparent theme-disabled:hover:bg-transparent',
        /** A ghost that rests in the secondary ink and rises to the primary one under the pointer,
         *  for a control that should not compete with the content it sits beside. `data-active`
         *  applies the same hover fill for keyboard-driven active states (such as a virtualized
         *  list's active cell). */
        quiet:
          'text-text-secondary hover:bg-surface-hover hover:active:bg-surface-pressed hover:text-text-primary data-[active]:bg-surface-hover data-[active]:text-text-primary popup-open:bg-surface-hover popup-open:text-text-primary theme-disabled:border-transparent theme-disabled:bg-transparent theme-disabled:hover:bg-transparent',
        /** An icon action under a message: a small padded square that rests in the alt secondary ink. */
        'message-action':
          'size-auto rounded-lg p-1.5 text-text-secondary-alt hover:bg-surface-hover hover:active:bg-surface-pressed hover:text-text-primary popup-open:bg-surface-hover popup-open:text-text-primary theme-disabled:border-transparent theme-disabled:bg-transparent theme-disabled:hover:bg-transparent',
        /** A message toolbar action that stays visible, such as the latest message's. */
        'message-hover': messageHoverClasses,
        /** A message toolbar action that fades in with its row; see `revealOnRowHoverClasses`. */
        'message-hover-reveal': `${messageHoverClasses} ${revealOnRowHoverClasses}`,
        /** An entry in a small action popover, such as a rating's reasons: it rests in the
         *  secondary ink, and the chosen entry, marked with `aria-pressed`, keeps the hover fill
         *  in the primary ink at semibold weight. */
        'popover-option':
          'w-full justify-start gap-3 rounded-theme-control text-text-secondary transition-none hover:bg-surface-hover hover:active:bg-surface-pressed hover:text-text-primary aria-pressed:bg-surface-hover aria-pressed:font-semibold aria-pressed:text-text-primary',
        /** A text action that reads as a link in a list or footer: no fill at rest or under the pointer,
         *  and a ring flush against the control. */
        'inline-link':
          'h-auto justify-start gap-2 rounded-none p-0 font-normal text-text-secondary hover:bg-transparent hover:text-text-primary focus-visible:ring-offset-0',
        /**
         * A previous or next arrow floating over a carousel's content, on the fixed surface.
         * Keeps pointer reachability at rest (carousel cards may host sandboxed iframes that
         * swallow pointer enter), nudges prominence on hover/focus on fine pointers, and
         * disables transitions and scale feedback under reduced motion or touch input.
         */
        'carousel-nav':
          'rounded-xl bg-surface-fixed p-2 text-text-fixed opacity-100 shadow-lg transition-[transform,scale,opacity,background-color,box-shadow] ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-surface-fixed-hover hover:shadow-xl motion-reduce:transition-none motion-safe:no-touch:hover:scale-[1.03] motion-safe:active:scale-[0.97] no-touch:opacity-90 no-touch:hover:opacity-100 no-touch:group-hover/carousel:opacity-100 no-touch:group-focus-within/carousel:opacity-100 focus-visible:opacity-100',
        /** A suggested first message on the welcome screen: a filled chip that wraps its text. */
        starter:
          'animate-starter-in cursor-pointer whitespace-normal motion-reduce:animate-none rounded-2xl bg-surface-secondary text-center font-normal text-text-secondary duration-200 hover:bg-surface-hover hover:text-text-primary focus-visible:ring-text-primary focus-visible:ring-offset-0',
        /** A compact text action in a toolbar, quiet until hovered. */
        toolbar:
          'rounded-sm bg-transparent px-2 py-1 text-xs font-normal text-text-secondary hover:bg-surface-hover popup-open:bg-surface-hover',
        /** A destination in a navigation rail. The fills are the theme's navigation roles, and the
         *  current destination is marked with `aria-pressed`, `aria-current="page"` on a link, or
         *  `popup-open` (`aria-haspopup` with `aria-expanded="true"` / `data-state="open"`), so a
         *  caller sets no class for it. Sidebar collapse toggles carry `aria-expanded` without
         *  `aria-haspopup` and stay unhighlighted. */
        nav: 'text-text-secondary hover:bg-surface-nav-hover hover:text-text-primary hover:active:bg-surface-pressed aria-pressed:bg-surface-nav-selected aria-pressed:text-text-primary aria-pressed:hover:bg-surface-nav-selected aria-[current=page]:bg-surface-nav-selected aria-[current=page]:text-text-primary aria-[current=page]:hover:bg-surface-nav-selected popup-open:bg-surface-nav-selected popup-open:text-text-primary popup-open:hover:bg-surface-nav-selected',
        /**
         * A control drawn over the user's own media (a lightbox toolbar, an image preview's close):
         * ghost-shaped, with the media ink and a tint of it on hover, so it stays legible on the
         * black media scrim whatever the page theme paints.
         */
        media: 'text-text-on-media hover:bg-text-on-media/10 popup-open:bg-text-on-media/10',
        /**
         * A compact action living inside a list row — a pinned row's unpin
         * badge, a conversation's overflow trigger, a table row's controls. The
         * rows stay `rounded-lg`; this sits one step inside them, so it
         * overrides the base radius rather than matching its host.
         */
        'row-action':
          'rounded-md hover:bg-surface-hover-alt hover:text-text-primary aria-expanded:bg-surface-hover-alt aria-expanded:text-text-primary data-[state=open]:bg-surface-hover-alt data-[state=open]:text-text-primary',
        /** A row action revealed by hover or keyboard focus, and kept visible
         * while its dialog or menu is open. Any touchscreen, including the one on
         * a 2-in-1 whose trackpad reports hover, always sees it. */
        'row-action-reveal':
          'shrink-0 rounded-md text-text-secondary transition-opacity hover:bg-surface-hover-alt hover:text-text-primary data-[open]:bg-surface-active data-[open]:text-text-primary data-[open]:opacity-100 popup-open:bg-surface-active popup-open:text-text-primary popup-open:opacity-100 no-touch:opacity-0 no-touch:focus-visible:opacity-100 no-touch:group-focus-within:opacity-100 no-touch:group-hover:opacity-100',
        link: 'text-text-primary underline-offset-4 hover:underline',
        /** Underlined recovery action inside an alert, using its current text color. */
        'alert-action':
          'rounded-sm align-baseline font-medium text-current underline underline-offset-2 hover:bg-transparent hover:opacity-80 focus-visible:ring-offset-0',
        /** A link-weight action in the accent color, such as the alternate way to confirm a sign-in. */
        'link-accent':
          'text-accent-primary underline-offset-4 hover:text-accent-primary-hover hover:underline',
        /** An action set inside a sentence in the hyperlink color, sized by its own text. */
        hyperlink: 'text-link underline-offset-4 hover:underline',
        submit:
          'bg-surface-submit text-text-on-status hover:bg-surface-submit-hover popup-open:bg-surface-submit-hover',
        /**
         * The toggle that heads a collapsible sidebar section, such as Chats,
         * Projects and Pinned. It stays a quiet label rather than a control:
         * no hover fill, because a heading that lights up competes with the
         * rows it heads. Its ring is inset because these sit flush against the
         * section body, and it carries its own metrics through the compound
         * below, since a section heading is sized by its text.
         */
        'section-header':
          'justify-start gap-1 rounded-lg px-1 py-2 text-sm font-medium text-text-secondary focus-visible:ring-inset focus-visible:ring-offset-0',
        /**
         * A quiet icon action sitting beside a section heading in the sidebar.
         * Unlike `row-action`, it recedes until hovered so the heading stays
         * the thing being read, and its ring sits inside the control because
         * these sit close enough that an offset one would cross a neighbour.
         * One radius step inside the heading row, like every other control that
         * sits on one.
         */
        /** The "Add" action in a panel section's header, beside its label: quiet ink that rises to
         *  primary on a hover fill. */
        'section-add':
          'gap-1.5 rounded-lg text-xs font-medium text-text-secondary hover:bg-surface-secondary hover:text-text-primary popup-open:bg-surface-secondary popup-open:text-text-primary focus-visible:ring-focus-control disabled:hover:bg-transparent disabled:hover:text-text-secondary',
        'section-action':
          'rounded-md text-text-secondary hover:bg-surface-active-alt hover:text-text-primary popup-open:bg-surface-active-alt popup-open:text-text-primary focus-visible:ring-inset focus-visible:ring-offset-0',
        /**
         * A control floating on the presentation surface — the sidebar
         * toggle in the chat header and its mirror in the mobile drawer
         * header, so the pair reads as one persistent button across views.
         * The fill is opaque and not transparent: the chat header is a
         * gradient that fades to nothing while the conversation scrolls
         * underneath, so a see-through control has message text moving
         * through it, and every neighbour in that row — model selector, new
         * chat, overflow menu — already sits on `bg-presentation`.
         * `duration-0` makes the hover fill instant: these sit over a
         * scrolling gradient, where the shared color transition reads as
         * lag rather than polish.
         */
        /** The back arrow at the head of a side panel's header: a quiet bordered square that takes
         *  the theme's control corner, so every panel's way out looks the same. */
        'panel-back':
          'shrink-0 rounded-theme-control border border-border-light text-text-secondary hover:bg-surface-secondary hover:text-text-primary theme-disabled:border-transparent theme-disabled:bg-transparent',
        'header-action':
          'rounded-theme-control border border-border-light bg-presentation text-text-primary duration-0 hover:bg-surface-active-alt hover:text-text-primary popup-open:bg-surface-active-alt popup-open:text-text-primary data-[active]:bg-surface-active data-[active]:hover:bg-surface-active',
        /**
         * Text that turns into its own editor when activated, such as a workspace
         * title or description. It reads as the text it stands for, so the caller
         * sets the typography on the text it renders and this adds only the hover
         * fill and the focus ring that mark it as a control.
         */
        'inline-edit':
          'justify-start whitespace-normal text-start hover:bg-surface-hover focus-visible:ring-inset focus-visible:ring-offset-0',
        /**
         * A whole card or list row that is one click target, such as a project
         * tile or a chat row. It carries no fill of its own because the card
         * around it owns the surface; it adds the hover fill and an inset ring,
         * and left-aligns its content, which the caller lays out.
         */
        /**
         * The header row that folds a tool call's details open: it reads as the
         * line of text it labels, so it takes no fill under the pointer or while
         * pressed, and a header with nothing to open keeps full opacity. Its ring
         * is inset because the row sits flush against the panel it opens.
         */
        disclosure:
          'w-full justify-start focus-visible:ring-focus-subtle focus-visible:ring-offset-0 disabled:opacity-100 theme-disabled:border-transparent theme-disabled:bg-transparent theme-disabled:text-text-secondary theme-disabled:hover:bg-transparent theme-disabled:hover:text-text-secondary theme-disabled:[&_*]:text-text-secondary',
        /** A disclosure that reads as one line of body text, such as a compacted summary's
         *  header: normal weight on an 18px line, its glyph slot spacing itself, and the default
         *  corner so its focus ring stays rounded. */
        /** The header row of a bordered panel that folds the panel's body open, such as a turn's
         *  subagent activity: the quiet ink rising to primary with a hover fill, and the control
         *  focus ring inset in the row because it sits flush against the panel's edge. */
        'disclosure-panel':
          'w-full justify-start text-start text-text-secondary hover:bg-surface-hover hover:active:bg-surface-pressed hover:text-text-primary focus-visible:ring-focus-control focus-visible:ring-inset focus-visible:ring-offset-0',
        'disclosure-line':
          'w-full justify-start gap-0 font-normal leading-4.5 focus-visible:ring-focus-subtle focus-visible:ring-offset-0 disabled:opacity-100',
        /**
         * A finished web search row: the same quiet disclosure as a tool header, at the status
         * line's type size, with no color fade so the chevron beside it appears at once.
         */
        'disclosure-search':
          'tool-status-text w-full justify-start font-normal text-text-secondary transition-none focus-visible:ring-focus-subtle focus-visible:ring-offset-0 disabled:opacity-100 theme-disabled:border-transparent theme-disabled:bg-transparent theme-disabled:text-text-secondary theme-disabled:hover:bg-transparent theme-disabled:hover:text-text-secondary theme-disabled:[&_*]:text-text-secondary',
        /**
         * A full-width answer row in an option list, such as the choices of an
         * `ask_user_question`. The fill follows the pointer instantly rather than
         * easing, so moving down a list reads as a cursor, while locking and
         * unlocking fades slowly: only opacity transitions while enabled, and a
         * disabled row, which cannot be hovered, eases its theme colors too.
         * The duration rides on `enabled:`/`disabled:` so it outranks the base
         * `duration-theme-fast` by specificity, which tailwind-merge cannot
         * resolve between the two. Reduced motion drops both fades.
         * `data-selected` marks the highlighted or chosen row.
         */
        option:
          'w-full select-none justify-start gap-2.5 whitespace-normal text-start font-normal text-text-primary transition-opacity enabled:duration-500 disabled:duration-500 disabled:transition-[opacity,color,background-color,border-color] motion-reduce:transition-none motion-reduce:disabled:transition-none hover:bg-surface-hover hover:active:bg-surface-pressed data-[selected=true]:bg-surface-active data-[selected=true]:hover:bg-surface-active',
        'activity-card': '',
        'fold-header': '',
        /** A soft filled card that is itself the button, with no hover fill: such as the sidebar's usage meter. */
        meter:
          'justify-start whitespace-normal rounded-2xl bg-surface-secondary text-start font-normal text-text-primary focus-visible:ring-inset focus-visible:ring-offset-0',
        card: 'justify-start whitespace-normal rounded-2xl text-start font-normal hover:bg-surface-hover focus-visible:ring-inset focus-visible:ring-offset-0',
        /** A small text action in the secondary ink beside a status line, such as a failed
         *  steer's Retry or a pending one's Cancel; it rises to the primary ink under the pointer. */
        'text-action':
          'rounded-sm text-xs text-text-secondary hover:text-text-primary focus-visible:ring-offset-0',
        /** A line of guidance that is also a way into the field it names, such as the ask popover's
         *  "type below" pointing at the composer: it reads as text, with a text cursor and no fill
         *  under the pointer, rises to the primary ink on hover, and keeps the focus ring. */
        hint: 'cursor-text rounded-md text-xs font-normal text-text-secondary hover:text-text-primary',
        /** The content of a list row whose row owns the highlight, such as a composer palette
         *  entry: it lays the row out and takes the pointer, and leaves fill and ink to the row. */
        'row-content':
          'flex cursor-pointer justify-start gap-2.5 px-2 text-start font-normal transition-none',
        /** An outlined chip that toggles a mode, its pressed state marked with `aria-pressed`. */
        'chip-toggle':
          'min-h-theme-target shrink-0 rounded-full border border-border-medium text-xs font-normal text-text-secondary hover:bg-surface-hover hover:text-text-primary focus-visible:ring-offset-0 aria-pressed:border-transparent aria-pressed:bg-surface-active-alt aria-pressed:text-text-primary aria-pressed:hover:bg-surface-active-alt',
        /** A borderless pill that toggles a mode, lit in the accent while `aria-pressed`. */
        'pill-toggle':
          'rounded-full text-xs font-normal text-text-secondary hover:bg-surface-hover hover:text-text-primary aria-pressed:bg-accent-primary/15 aria-pressed:text-accent-primary aria-pressed:hover:bg-accent-primary/15 aria-pressed:hover:text-accent-primary',
        /** A composer pill that opens a popover with its value, such as Thinking: primary ink,
         *  and kept lit while the popover it controls is expanded. */
        'composer-pill':
          'gap-1 rounded-theme-control-round font-normal text-text-primary hover:bg-surface-hover focus-visible:ring-offset-0 aria-expanded:bg-surface-hover',
        /** A composer control that opens a popover from an icon, such as the reasoning menu: it
         *  rests in the secondary ink and takes the primary one while hovered or expanded. */
        'composer-trigger':
          'gap-1.5 rounded-xl text-text-secondary hover:bg-surface-hover hover:text-text-primary focus-visible:ring-offset-0 aria-expanded:bg-surface-hover aria-expanded:text-text-primary',
        /** A tool on the composer bar that turns on and off for the next message. Off, it is an
         *  outline with secondary ink, a shortcut waiting to be used; on (`aria-pressed`), it fills
         *  with the accent, the same pressed language as `pill-toggle`. Without `aria-pressed` it
         *  is a launcher that opens something, and keeps the outline. `data-split` squares its end
         *  where a second control, such as a mode menu, continues the same pill. */
        'composer-tool':
          'gap-1.5 rounded-theme-control data-[split]:rounded-e-none border border-border-medium bg-transparent text-sm font-normal text-text-secondary hover:bg-surface-hover hover:text-text-primary focus-visible:ring-offset-0 aria-expanded:bg-surface-hover aria-expanded:text-text-primary aria-pressed:border-transparent aria-pressed:bg-accent-primary/15 aria-pressed:text-accent-primary-hover aria-pressed:hover:bg-accent-primary/25 aria-pressed:hover:text-accent-primary-hover',
        /** An invisible target laid over a custom-drawn control, such as a stop on a slider rail:
         *  it draws only its focus ring, inside its own box. */
        'hit-area':
          'rounded-full bg-transparent focus-visible:ring-inset focus-visible:ring-offset-0',
        /** A field-height control that fills a value by importing a file, such as a service
         *  account key: a quiet field in the secondary ink that turns to the success ink under the
         *  pointer, and reports the import's outcome through `data-status`. */
        'field-import':
          'rounded-sm bg-surface-secondary text-xs font-normal text-text-secondary hover:bg-surface-hover hover:text-status-success focus-visible:ring-text-primary data-[status=invalid]:text-text-destructive data-[status=success]:text-status-success',
      },
      size: {
        default: 'h-theme-button px-theme-button-x py-2',
        /** Default-height actions with less horizontal padding, such as Copy link. */
        dense: 'h-theme-button px-3 py-2',
        /** Compact text controls that share a toolbar row with a compact dropdown. */
        compact: 'h-theme-button-compact gap-1.5 px-2.5 py-2 text-xs',
        /** `compact` with 44px to press under a finger, for an answer or an action that is taken
         *  on a phone as often as at a desk. What is drawn stays the same size. */
        'compact-touch':
          'h-theme-button-compact touch:relative touch:after:absolute touch:after:inset-x-0 touch:after:-inset-y-1.5 gap-1.5 px-2.5 py-2 text-xs',
        /**
         * A chip, the text counterpart of `icon-xs`: the reset beside a list that
         * matched nothing, and anything else that offers a way out without asking
         * to be the thing the eye lands on.
         */
        xs: 'h-theme-button-xs rounded-md px-2.5 text-xs',
        sm: 'h-theme-button-sm rounded-lg px-3',
        /** A small filter button with the full touch target on touch screens. */
        'sm-touch': 'h-theme-button-sm touch:min-h-theme-control-touch rounded-lg px-3',
        lg: 'h-theme-button-lg rounded-lg px-8',
        /** The height of a sign-in form's submit button, the `authButtonHeight` role. */
        auth: 'h-theme-auth-button px-theme-button-x',
        /** The other actions of the sign-in flow, the `authActionHeight` role. */
        'auth-action': 'h-theme-auth-action px-theme-button-x',
        /** Default height with the generous pad of a dialog's confirming action. */
        wide: 'h-theme-button px-8',
        /** Default height with a snug pad, for a text action that sits close to its neighbors. */
        snug: 'h-theme-button p-1',
        /** The target-floor height and `xs` text with a snug pad, for a compact text action set
         *  among a list's icon columns, such as a section's Show all, so its fill stays clear of
         *  the column before them. */
        'snug-xs': 'h-theme-target rounded-md px-1 text-xs',
        /** Sized by its own text with no pad, for an action set inside a sentence. */
        bare: 'h-auto p-0',
        /** `bare` at the small text size with a tight gap, for an inline toggle beside its glyph
         *  such as a clipped text's Show more. */
        'bare-xs': 'h-auto gap-1 p-0 text-xs',
        icon: 'size-theme-button',
        /** A small icon that sits in a text row, such as a search row's details button. */
        'icon-inline': 'size-auto rounded-md p-1',
        'icon-sm': 'size-theme-icon-button-sm p-0',
        /** A square icon button exactly as tall as the `sm` labeled Button, for the icon actions
         *  that sit in a row with one. */
        'icon-button-sm': 'size-theme-button-sm rounded-lg p-0',
        'icon-xs': 'size-theme-button-xs',
        /** `icon-xs` with 44px to press under a finger, drawn at the same size. */
        'icon-touch':
          'size-theme-button-xs touch:relative touch:after:absolute touch:after:-inset-2',
        /**
         * A square icon control on the theme's control height — the size of
         * every button in the composer's action row, for a control that has to
         * line up with them.
         */
        'icon-theme': 'min-h-theme-target min-w-theme-target size-theme-control p-0',
        /** A text control in the row of the message field, as high as the controls beside it, with
         *  44px to press under a finger. Its glyph starts below the first letter of the text. */
        composer:
          'h-theme-control touch:relative touch:after:absolute touch:after:inset-x-0 touch:after:-inset-y-1 gap-1.5 px-2.25 text-xs max-sm:px-3.25',
        theme:
          'min-h-theme-target min-w-theme-target h-theme-control gap-theme-control-gap px-theme-control-x',
        /** `theme` at the small text size, for a text action beside the round controls of the message
         *  field that is as easy to press as they are. */
        'theme-xs': 'h-theme-control touch:min-h-theme-control-touch px-theme-control-x text-xs',
        /** The padding of a list row that is itself the click target. */
        row: 'h-auto gap-3 px-3.5 py-3',
        /** A compact labeled navigation row, with room for translated names to wrap. */
        'nav-row':
          'h-auto min-h-theme-button justify-start gap-3 whitespace-normal px-2 py-2 text-start font-normal',
        /** The padding of a tile that reserves a corner for an overflow menu. */
        tile: 'h-auto gap-0 p-4 pe-12',
        /** Content stacked in rows inside the button, as a card's figure, bar and caption. */
        stack: 'h-auto flex-col items-stretch gap-2 px-3 py-2.5',
      },
      shape: {
        default: 'rounded-lg',
        /** The corner of a sign-in form's controls, the `authControlRadius` role. */
        soft: 'rounded-theme-auth-control',
        /** The corner of the sign-in flow's other actions, the `authActionRadius` role. */
        'auth-action': 'rounded-theme-auth-action',
        theme: 'rounded-theme-control',
        round: 'rounded-theme-control-round',
        /** One step tighter than the default, for a control set inside a card whose own corner is
         *  the default's, such as the action under a failed reply. */
        nested: 'rounded-md',
        /** Concentric inner corner for a control set close to the edge of a popover card. */
        'popover-inset': 'rounded-theme-popover-inset',
        /** The two halves of one filled button: the action, and the arrow with the other ways to do
         *  it. The arrow is only as wide as its glyph needs, or a finger does. */
        'split-start': 'rounded-lg rounded-e-none',
        'split-end':
          'touch:px-2.5 touch:after:-end-2.5 border-text-on-status/35 rounded-lg rounded-s-none border-s px-1.5',
        unset: '',
      },
    },
    compoundVariants: [
      /* An outlined icon button is chrome: a theme that draws no chrome outline leaves it ghost-shaped. */
      {
        variant: ['outline', 'subtle'],
        size: ['icon', 'icon-sm', 'icon-button-sm', 'icon-xs', 'icon-theme'],
        class: 'border-border-chrome',
      },
      {
        variant: 'subtle',
        shape: 'unset',
        class: 'rounded-xl',
      },
      /* A section heading is sized by its own text, so it opts out of the
       * default size recipe that every other caller supplies explicitly.
       * Without this the default size's height and padding are emitted after the variant and
       * win the merge, giving a 40px control in a 32px header row. */
      {
        variant: 'section-header',
        size: 'default',
        class: 'h-auto px-1 py-2',
      },
      /* These carry their own box, which the default size's height and padding would otherwise win. */
      { variant: 'message-action', size: 'default', class: 'size-auto p-1.5' },
      {
        variant: ['message-hover', 'message-hover-reveal'],
        size: 'default',
        class: 'size-auto p-1.5',
      },
      { variant: 'section-add', size: 'default', class: 'h-theme-button-xs px-2' },
      { variant: 'popover-option', size: 'default', class: 'h-auto p-2' },
      { variant: 'inline-link', size: 'default', class: 'h-auto p-0' },
      { variant: 'carousel-nav', size: 'default', class: 'h-auto p-2' },
      { variant: 'toolbar', size: 'default', class: 'h-auto px-2 py-1' },
      { variant: 'starter', size: 'default', class: 'h-auto px-4 py-2.5' },
      /* Sized by its own label, so a long option wraps instead of clipping. */
      {
        variant: 'option',
        size: 'default',
        class: 'h-auto px-2.5 py-2',
      },
      /* Sized and shaped by the row it heads, like `section-header`. */
      {
        variant: 'disclosure',
        size: 'default',
        class: 'h-auto rounded-none p-0',
      },
      /* Sized by its glyph slot and status line, and pill-shaped so its focus ring hugs the row. */
      {
        variant: 'disclosure-search',
        size: 'default',
        class: 'h-auto rounded-full p-0',
      },
      /* Sized by the text it stands for, like `section-header`, so the default
       * size recipe must not pad it away from the content it lines up with. */
      {
        variant: 'inline-edit',
        size: 'default',
        class: 'h-auto px-0 py-1',
      },
      /* `size: 'sm'` brings its own `rounded-lg`, emitted after the variant
       * and so winning the merge. A text-bearing header control keeps the
       * row's `rounded-xl` corner, matching the icon-sized ones beside it.
       * Gated on `shape: 'unset'` like `subtle` above: a compound is emitted
       * after the shape recipe, so an ungated one would silently outrank a
       * caller that asked for `shape="theme"` or `shape="round"`. */
      {
        variant: 'header-action',
        size: 'sm',
        shape: 'unset',
        class: 'rounded-theme-control',
      },
      /* These carry their own box, which the default size's height and padding would otherwise win. */
      { variant: 'alert-action', size: 'default', class: 'h-auto p-0' },
      { variant: 'text-action', size: 'default', class: 'h-auto p-0' },
      { variant: 'hint', size: 'default', class: 'h-auto p-0' },
      { variant: 'row-content', size: 'default', class: 'h-auto px-2 py-0' },
      { variant: 'chip-toggle', size: 'default', class: 'h-auto px-2 py-0.5' },
      { variant: 'pill-toggle', size: 'default', class: 'h-auto px-2 py-0.5' },
      { variant: 'composer-pill', size: 'default', class: 'h-theme-button-compact px-2.5 py-0' },
      { variant: 'composer-trigger', size: 'default', class: 'h-theme-button-compact px-2 py-0' },
      { variant: 'composer-tool', size: 'default', class: 'h-theme-button-compact px-2.5 py-0' },
      { variant: 'hit-area', size: 'default', class: 'h-auto p-0' },
      { variant: 'disclosure-line', size: 'default', class: 'h-auto p-0' },
      { variant: 'disclosure-panel', size: 'default', class: 'h-auto px-3' },
      { variant: 'field-import', size: 'default', class: 'h-theme-field px-2 py-2' },
    ],
    defaultVariants: {
      variant: 'default',
      size: 'default',
      shape: 'unset',
    },
  },
);

/** A status card keeps native focus and its content-sized box. Unlike action buttons,
 * unavailable details dim the whole card without replacing its surface or descendant ink. */
const buttonVariants: (props?: ButtonVariantOptions) => string = (props) => {
  if (props?.variant === 'fold-header') {
    return cn(
      'text-text-secondary hover:text-text-secondary focus-visible:ring-focus-subtle inline-flex h-auto items-center justify-start gap-2 bg-transparent p-0 py-1 hover:bg-transparent focus-visible:ring-2 focus-visible:ring-offset-0 focus-visible:outline-none',
      props.shape === 'default' ? 'rounded-lg' : 'rounded-none',
      props.class,
      props.className,
    );
  }
  return props?.variant === 'activity-card'
    ? cn(
        'border-border-light bg-surface-secondary flex w-full flex-col gap-1 rounded-lg border px-3 py-2 text-start transition',
        props.class,
        props.className,
      )
    : buttonVariantRecipe(
        props == null ? props : { ...props, shape: props.shape == null ? 'unset' : props.shape },
      );
};

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

const alertFills = {
  error: 'bg-status-error/15 hover:bg-status-error/21 hover:active:bg-status-error/25',
  warning: 'bg-status-warning/15 hover:bg-status-warning/21 hover:active:bg-status-warning/25',
  info: 'bg-status-info/15 hover:bg-status-info/21 hover:active:bg-status-info/25',
  success: 'bg-status-success/15 hover:bg-status-success/21 hover:active:bg-status-success/25',
};

const alertGhost = {
  error:
    'hover:bg-status-error/15 active:bg-status-error/25 hover:active:bg-status-error/25 focus-visible:bg-status-error/15 focus-visible:ring-status-error focus-visible:ring-offset-0 hover:text-[color:color-mix(in_srgb,rgb(var(--status-error))_62%,rgb(var(--text-primary)))] focus-visible:text-[color:color-mix(in_srgb,rgb(var(--status-error))_62%,rgb(var(--text-primary)))]',
  warning:
    'hover:bg-status-warning/15 active:bg-status-warning/25 hover:active:bg-status-warning/25 focus-visible:bg-status-warning/15 focus-visible:ring-status-warning focus-visible:ring-offset-0 hover:text-[color:color-mix(in_srgb,rgb(var(--status-warning))_62%,rgb(var(--text-primary)))] focus-visible:text-[color:color-mix(in_srgb,rgb(var(--status-warning))_62%,rgb(var(--text-primary)))]',
  info: 'hover:bg-status-info/15 active:bg-status-info/25 hover:active:bg-status-info/25 focus-visible:bg-status-info/15 focus-visible:ring-status-info focus-visible:ring-offset-0 hover:text-[color:color-mix(in_srgb,rgb(var(--status-info))_62%,rgb(var(--text-primary)))] focus-visible:text-[color:color-mix(in_srgb,rgb(var(--status-info))_62%,rgb(var(--text-primary)))]',
  success:
    'hover:bg-status-success/15 active:bg-status-success/25 hover:active:bg-status-success/25 focus-visible:bg-status-success/15 focus-visible:ring-status-success focus-visible:ring-offset-0 hover:text-[color:color-mix(in_srgb,rgb(var(--status-success))_62%,rgb(var(--text-primary)))] focus-visible:text-[color:color-mix(in_srgb,rgb(var(--status-success))_62%,rgb(var(--text-primary)))]',
};

const Button: React.ForwardRefExoticComponent<
  ButtonProps & React.RefAttributes<HTMLButtonElement>
> = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, shape, asChild = false, type = 'button', ...props }, ref) => {
    const tone = React.useContext(AlertTone);
    const tinted = tone && tone !== 'neutral' && tone !== 'error-quiet' ? tone : null;
    const soft =
      tinted != null &&
      (variant === 'outline' ||
        variant === 'secondary' ||
        variant === 'alert-action' ||
        (variant === 'ghost' && (size === 'xs' || size === 'sm')));
    const ghostIcon = tinted != null && variant === 'ghost' && size === 'icon-sm';
    const Comp = asChild ? Slot : 'button';
    return (
      <Comp
        type={asChild ? undefined : type}
        data-activity-card={variant === 'activity-card' || undefined}
        className={cn(
          buttonVariants({
            variant: soft || ghostIcon ? null : variant,
            size: soft ? 'sm-touch' : size,
            shape,
          }),
          soft && alertFills[tinted],
          soft &&
            'text-[color:color-mix(in_srgb,currentColor_62%,rgb(var(--text-primary)))] forced-colors:border',
          ghostIcon && alertGhost[tinted],
          className,
        )}
        ref={ref}
        {...props}
      />
    );
  },
);
Button.displayName = 'Button';

export { Button, buttonVariants };
