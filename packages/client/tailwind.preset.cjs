/** @type {import('tailwindcss').Config} */
module.exports = {
  theme: {
    extend: {
      fontFamily: {
        'theme-ui': ["var(--theme-font-family, Inter, 'Inter Fallback', sans-serif)"],
        /** A dialog title's family, the display family unless a theme names its own. */
        'theme-dialog-title': [
          'var(--theme-dialog-title-font-family, var(--theme-display-font-family, inherit))',
        ],
      },
      fontWeight: {
        /** A theme-sized control's label weight. */
        'theme-control': 'var(--theme-control-font-weight, 500)',
        /** A dialog title's weight; `-weight` keeps it apart from the family of the same name. */
        'theme-dialog-title-weight': 'var(--theme-dialog-title-font-weight, 600)',
        /** A field label's weight, the weight of the text around it by default. */
        'theme-label': 'var(--theme-label-font-weight, inherit)',
      },
      height: {
        'theme-control': 'var(--theme-control-height, 2.25rem)',
        'theme-switch': 'var(--theme-switch-height, 1.5rem)',
        /** The Button's default and `sm` heights, held at WCAG 2.5.8's 24px target minimum with
         *  `max()` so a stored theme that names less still loads and draws a reachable control. */
        'theme-button': 'max(var(--theme-button-height, 2.5rem), 24px)',
        'theme-button-sm': 'max(var(--theme-button-height-sm, 2.25rem), 24px)',
        'theme-button-xs': 'max(var(--theme-button-height-xs, 1.75rem), 24px)',
        'theme-button-lg': 'max(var(--theme-button-height-lg, 2.75rem), 24px)',
        'theme-button-compact': 'max(var(--theme-button-height-compact, 2rem), 24px)',
        /** A form field's height, and the large `title` field's. Held at `--lc-field-floor`, which
         *  the package's field stylesheet sets on touch devices only, so text floored at 16px there
         *  keeps a line of room at a small UI scale. */
        'theme-field': 'max(var(--theme-field-height, 2.5rem), var(--lc-field-floor, 0px))',
        'theme-field-lg': 'max(var(--theme-field-height-lg, 3rem), var(--lc-field-floor, 0px))',
        /** The sign-in form's floating-label field, held at the same floor, and submit button. */
        'theme-auth-field':
          'max(var(--theme-auth-field-height, 3.25rem), var(--lc-field-floor, 0px))',
        'theme-auth-button': 'var(--theme-auth-button-height, 3rem)',
        'theme-auth-action': 'var(--theme-auth-action-height, 2.5rem)',
        /** WCAG 2.5.8's 24px target minimum, fixed so a theme can draw controls larger, never
         *  smaller. */
        'theme-target': '24px',
        /** A header cell: the table's vertical cell space on both sides of one text line. */
        'theme-table-head': 'calc(var(--theme-table-cell-space-y, 1rem) * 2 + 1rem)',
        /** A compact header: half the cell space on both sides of a text-sm line. */
        'theme-table-head-compact': 'calc(var(--theme-table-cell-space-y, 1rem) + 1.25rem)',
      },
      minHeight: {
        /** WCAG 2.5.8's 24px target minimum, fixed so a theme can draw controls larger, never
         *  smaller. */
        'theme-target': '24px',
      },
      minWidth: {
        /** WCAG 2.5.8's 24px target minimum, fixed so a theme can draw controls larger, never
         *  smaller. */
        'theme-target': '24px',
        /** The narrowest a tab trigger draws. */
        'theme-tab': 'max(var(--theme-tab-min-width, 100px), 24px)',
        /** The narrowest a field Dropdown's list draws. */
        'theme-list': 'var(--theme-list-min-width, 8rem)',
      },
      maxHeight: {
        /** The tallest a field Dropdown's list draws before it scrolls, never past the room the
         *  popover leaves between its trigger and the viewport's edge. */
        'theme-list':
          'min(var(--theme-list-max-height, 24rem), var(--popover-available-height, 100dvh))',
      },
      inset: {
        /** Where a sign-in label rests in its field: centered 2px low, as on the stock 44px field,
         *  and never past the field's bottom edge at the 24px minimum height. Read on the label, so
         *  `lh` is the label's own line. */
        'theme-auth-label-rest': 'min(calc(50% - 0.5lh + 2px), calc(100% - 1lh))',
      },
      width: {
        /** Never narrower than the track is tall, so the knob always has somewhere to travel. */
        'theme-switch':
          'max(var(--theme-switch-width, 2.75rem), var(--theme-switch-height, 1.5rem))',
      },
      spacing: {
        'theme-icon-button-xs': 'max(calc(var(--spacing, 0.25rem) * 6), 24px)',
        'theme-compact': 'var(--theme-space-compact, 0.375rem)',
        'theme-normal': 'var(--theme-space-normal, 0.75rem)',
        'theme-control': 'var(--theme-control-height, 2.25rem)',
        /** Square sizes: icon buttons as wide as their row is tall (never under the 24px target
         *  floor, like the height they follow), the checkbox, and icons. */
        'theme-button': 'max(var(--theme-button-height, 2.5rem), 24px)',
        'theme-button-sm': 'max(var(--theme-button-height-sm, 2.25rem), 24px)',
        'theme-button-xs': 'max(var(--theme-button-height-xs, 1.75rem), 24px)',
        'theme-icon-button-sm': 'max(var(--theme-icon-button-size-sm, 2rem), 24px)',
        'theme-checkbox': 'var(--theme-checkbox-size, 1rem)',
        'theme-icon': 'var(--theme-icon-size, 1rem)',
        'theme-icon-md': 'var(--theme-icon-size-md, 1.25rem)',
        'theme-icon-lg': 'var(--theme-icon-size-lg, 1.5rem)',
        /** A square control inside the sign-in field, 4px off its edges, never under the 24px
         *  target and never over the stock 2.25rem the field's end padding reserves: the password
         *  field's reveal and copy buttons. */
        'theme-auth-field-action':
          'clamp(24px, calc(var(--theme-auth-field-height, 3.25rem) - 0.5rem), 2.25rem)',
        /** A theme-sized control's inline padding and gap, falling back to the shared spacing it
         *  read before, for a stylesheet that predates the roles. */
        'theme-button-x': 'var(--theme-button-padding-x, 1rem)',
        'theme-control-x': 'var(--theme-control-padding-x, var(--theme-space-normal, 0.75rem))',
        'theme-control-gap': 'var(--theme-control-gap, var(--theme-space-compact, 0.375rem))',
        /** A dialog's inline padding and the gap between its title and description. */
        'theme-dialog-x': 'var(--theme-dialog-padding-x, 1.5rem)',
        /** A form field's vertical padding. */
        'theme-field-y': 'var(--theme-field-padding-y, 0.5rem)',
        'theme-dialog-header': 'var(--theme-dialog-header-gap, 0.375rem)',
        /**
         * The comfortable tap target (2.75rem / 44px), held against the theme's
         * own control height with `max()` so a theme that already draws larger
         * controls is never shrunk on a phone. Pair it
         * with `touch:`.
         */
        'theme-control-touch': 'max(var(--theme-control-height, 2.25rem), 2.75rem)',
        /** The switch knob inside the track's 2px border, in px so it holds at any root size,
         *  and how far it travels when checked (the borders cancel out of the travel). */
        'theme-switch-thumb': 'max(0px, calc(var(--theme-switch-height, 1.5rem) - 4px))',
        'theme-switch-travel':
          'max(0px, calc(var(--theme-switch-width, 2.75rem) - var(--theme-switch-height, 1.5rem)))',
        'theme-table-cell': 'var(--theme-table-cell-space-y, 1rem)',
        /** The compact and dense table sizes: half and a quarter of the cell space. */
        'theme-table-cell-compact': 'calc(var(--theme-table-cell-space-y, 1rem) / 2)',
        'theme-table-cell-dense': 'calc(var(--theme-table-cell-space-y, 1rem) / 4)',
      },
      keyframes: {
        /** Discord-style "connecting" dots: each dot lifts and brightens in
         *  turn, so a stalled request still shows motion. Lives in the preset
         *  because `LoadingDots` ships from this package and the app's own
         *  config extends it. */
        'loading-dot': {
          '0%, 70%, 100%': { opacity: '0.35', transform: 'translateY(0)' },
          '35%': { opacity: '1', transform: 'translateY(-2px)' },
        },
        /** A conversation starter fading in, staggered by position through `--starter-delay`.
         *  Lives in the preset, like `loading-dot`, because the `starter` Button variant ships
         *  from this package. */
        'starter-in': {
          from: { opacity: '0' },
          to: { opacity: '1' },
        },
        'accordion-down': {
          from: { height: '0' },
          to: { height: 'var(--radix-accordion-content-height)' },
        },
        'accordion-up': {
          from: { height: 'var(--radix-accordion-content-height)' },
          to: { height: '0' },
        },
        'caret-blink': {
          '0%,70%,100%': { opacity: '1' },
          '20%,50%': { opacity: '0' },
        },
        /** Radix Collapsible exposes its own height variable, not the accordion one. Lives in
         *  the preset because chat components that ship from @librechat/chat animate with it.
         *  The fade rides along so the rows dissolve instead of squashing. Both open and close
         *  decelerate smoothly with ease-out so dismissals respond immediately on input. */
        'collapsible-down': {
          from: { height: 0, opacity: 0 },
          to: { height: 'var(--radix-collapsible-content-height)', opacity: 1 },
        },
        'collapsible-up': {
          from: { height: 'var(--radix-collapsible-content-height)', opacity: 1 },
          to: { height: 0, opacity: 0 },
        },
        /** Pins a panel at `--hold-width` while its container resizes around it, then
         *  releases it to the container. Lasts as long as `collapsible-down`. */
        'hold-width': {
          'from, to': { width: 'var(--hold-width)' },
        },
      },
      animation: {
        'loading-dot': 'loading-dot 1.2s ease-in-out var(--loading-dot-delay, 0ms) infinite',
        'starter-in': 'starter-in 0.3s ease-in-out var(--starter-delay, 0ms) backwards',
        'accordion-down': 'accordion-down 0.2s ease-out',
        'accordion-up': 'accordion-up 0.2s ease-out',
        'caret-blink': 'caret-blink 1.25s ease-out infinite',
        /** Two panels trading places set one `--collapsible-duration` and `--collapsible-ease`
         *  for both rolls; paced apart, their combined height overshoots. */
        'collapsible-down':
          'collapsible-down var(--collapsible-duration, 0.3s) var(--collapsible-ease, cubic-bezier(0, 0, 0.2, 1))',
        'collapsible-up':
          'collapsible-up var(--collapsible-duration, 0.2s) var(--collapsible-ease, cubic-bezier(0.23, 1, 0.32, 1))',
        'hold-width': 'hold-width 0.3s',
      },
      /**
       * `rounded-sm` through `rounded-3xl` are not restated here: `@librechat/client/theme.css`
       * maps them onto `--theme-radius-*` as `@theme inline`, the same declarations the app
       * compiles, so a consumer's corners are the app's and follow the same theme.
       */
      borderRadius: {
        'theme-control': 'var(--theme-control-radius, 0.75rem)',
        /** Inner corner of a control nested inside a `rounded-theme-control` container, concentric
         *  with the outer radius (`outer - inset`), clamped at 0px for sharp themes. */
        'theme-control-inset':
          'max(0px, calc(var(--theme-control-radius, 0.75rem) - var(--theme-control-inset, calc(0.25rem + 1px))))',
        'theme-control-round': 'var(--theme-round-control-radius, 9999px)',
        'theme-surface': 'var(--theme-surface-radius, 1rem)',
        'theme-popover': 'var(--theme-popover-radius, 1rem)',
        /** Inner corner of a control 8px inside the border of a `rounded-theme-popover` card,
         *  concentric with it, clamped at 0px for sharp themes. */
        'theme-popover-inset':
          'max(0px, calc(var(--theme-popover-radius, 1rem) - var(--theme-popover-inset, calc(0.5rem + 1px))))',
        'theme-menu-panel': 'var(--theme-menu-panel-radius, 1rem)',
        'theme-hover-card': 'var(--theme-hover-card-radius, 0.75rem)',
        'theme-combobox': 'var(--theme-combobox-radius, 1rem)',
        'theme-combobox-item': 'var(--theme-combobox-item-radius, 0.5rem)',
        'theme-compact-panel': 'var(--theme-compact-panel-radius, 0.5rem)',
        'theme-composer-action': 'var(--theme-composer-action-radius, 9999px)',
        'theme-auth-control': 'var(--theme-auth-control-radius, 0.75rem)',
        'theme-auth-action': 'var(--theme-auth-action-radius, 0.5rem)',
        'theme-surface-lg': 'var(--theme-large-surface-radius, 1.5rem)',
        'theme-composer': 'var(--theme-composer-radius, 1.75rem)',
        'theme-call': 'var(--theme-call-radius, 1rem)',
        'theme-tab': 'var(--theme-tab-radius, 0.185rem)',
        'theme-checkbox': 'var(--theme-checkbox-radius, calc(0.5rem - 4px))',
      },
      boxShadow: {
        'theme-surface':
          'var(--theme-elevation-surface, 0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1))',
      },
      /** The width and offset of the keyboard focus outline, the `focusRingWidth` and `focusRingOffset` roles. */
      outlineWidth: {
        'theme-focus': 'var(--theme-focus-ring-width, 2px)',
      },
      outlineOffset: {
        'theme-focus': 'var(--theme-focus-ring-offset, 2px)',
      },
      transitionDuration: {
        'theme-fast': 'var(--theme-motion-fast, 150ms)',
        'theme-normal': 'var(--theme-motion-normal, 200ms)',
      },
      transitionProperty: {
        /** A control that fades in with its row and keeps a hover tint: naming opacity alone
         *  would drop the color fade a `Button` brings. */
        reveal: 'opacity, color, background-color',
        /** Two labels sharing one slot that swap by fading, sliding and blurring. */
        crossfade: 'opacity, transform, filter',
        /** A column that widens or narrows with the chat-width preference. */
        'max-width': 'max-width',
        /** A progress ring filling as its dash offset falls. */
        'stroke-dashoffset': 'stroke-dashoffset',
        /** A card that widens or narrows as a panel inside it opens or closes. */
        width: 'width',
        /** A container easing only its measured height (e.g. `AutoHeight`). */
        height: 'height',
        /** A disclosure grid easing only its track height (`0fr` <-> `1fr`). */
        'grid-rows': 'grid-template-rows',
        /** A disclosure chevron fading in on hover and rotating when expanded. */
        chevron: 'opacity, transform, rotate',
        /** A compact control easing only its horizontal label track (`0fr` <-> `1fr`). */
        'grid-cols': 'grid-template-columns',
        /** Stacked status labels swapping vertically via opacity and translate. */
        slide: 'opacity, translate',
        /** A visibility-gated overlay easing opacity and transform before hiding. */
        overlay: 'opacity, transform, visibility',
      },
      blur: {
        /** The soft blur a crossfading label passes through on its way out or in. */
        crossfade: '2px',
      },
    },
  },
  plugins: [
    /**
     * The published components write `animate-in`, `fade-in-0`, `zoom-in-95` and
     * `slide-in-from-*` (dialogs, popovers, dropdowns), which this plugin owns.
     * It belongs in the preset rather than in the app's config alone: a consumer
     * following the documented setup loads only this file, and without it those
     * classes generate nothing and the surfaces appear without their motion.
     * Declared as a peer dependency so the consumer's install provides it.
     */
    require('tailwindcss-animate'),
    /** The fold's animation properties need distinct names: `ease-*` also controls transitions,
     *  and the design parser reads the plugin's `fill-mode-*` utilities as SVG fill colors. */
    {
      handler: ({ addUtilities }) => {
        addUtilities({
          '.animation-ease-fold': {
            animationTimingFunction: 'cubic-bezier(0.16, 1, 0.3, 1)',
          },
          '.animation-fill-forwards': { animationFillMode: 'forwards' },
        });
      },
    },
    /**
     * A bare function rather than `plugin()` from `tailwindcss/plugin`, because
     * this preset ships as a raw file through the `./tailwind-preset` export and
     * `tailwindcss` is a devDependency here. Requiring it would fail to resolve
     * for an external consumer under pnpm or Yarn PnP. Tailwind accepts a plain
     * function in `plugins`; the wrapper only adds option and config handling
     * this variant does not need.
     */
    ({ addVariant }) => {
      /**
       * Styling that applies only in the high contrast appearance modes, the
       * same way `dark:` applies only under the `dark` class. Distinct from
       * Tailwind's built-in `contrast-more:`, which is the raw
       * `prefers-contrast: more` media query: this follows the resolved app
       * mode, so it covers an explicit `high-contrast-light` /
       * `high-contrast-dark` choice as well as the OS preference.
       */
      addVariant('high-contrast', 'html.high-contrast &');

      /**
       * Touch is reachable at all — `any-pointer`, deliberately not `pointer`.
       * `pointer` describes only the PRIMARY pointing device, so a 2-in-1 driven
       * by its trackpad reports `fine` with its touchscreen right there, and a
       * tap-target floor written against `(pointer: coarse)` would never reach
       * the finger it exists for.
       *
       * Not the query `useFocusChatEffect` and the composer's focus guard branch
       * on, though it looks like it: those ask "would focusing raise an on-screen
       * keyboard over the thread", which is a question about the primary input and
       * must keep answering `fine` for the trackpad user on that same 2-in-1. A
       * tap target asks the other question — whether a finger can reach the
       * control at all — so the two queries differ on purpose.
       */
      addVariant('touch', '@media (any-pointer: coarse)');

      /**
       * For hiding something until hover. Hover-gating alone strands the finger
       * user of a 2-in-1, because `(hover: hover)` is true there (it describes
       * the trackpad) while the touchscreen sits right next to it, so the hidden
       * state also needs the absence of any coarse pointer. The absence alone is
       * not enough either: it matches a pointerless or print context, where no
       * hover can ever reveal the control again, so both conditions nest.
       *
       * `not all and`, not the Media Queries Level 4 `not (...)`, because
       * lightningcss lowers this for the production build's browser targets.
       */
      addVariant('no-touch', {
        '@media (hover: hover)': { '@media not all and (any-pointer: coarse)': '@slot' },
      });
    },
  ],
};
