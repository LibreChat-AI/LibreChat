// Semantic colors are declared in
// packages/client/src/theme/tokens.css, which src/style.css imports. The radius scale and the
// sans and mono families are theme-owned properties mapped in src/style.css.
const libreChatTailwindPreset = require('../packages/client/tailwind.preset.cjs');
const compatibilityColors = require('../packages/client/tailwind.compat.cjs');

/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    './src/**/*.{js,jsx,ts,tsx}',
    // Include component library files
    '../packages/client/src/**/*.{js,jsx,ts,tsx}',
    '../packages/chat/src/**/*.{js,jsx,ts,tsx}',
  ],
  // darkMode: 'class',
  darkMode: ['class'],
  presets: [libreChatTailwindPreset],
  theme: {
    extend: {
      colors: compatibilityColors,
      width: {
        authPageWidth: '370px',
      },
      transitionProperty: {
        /** A header toggle easing only its horizontal label track (`0fr` <-> `1fr`). */
        'grid-cols': 'grid-template-columns',
      },
      keyframes: {
        'accordion-down': {
          from: { height: 0 },
          to: { height: 'var(--radix-accordion-content-height)' },
        },
        'accordion-up': {
          from: { height: 'var(--radix-accordion-content-height)' },
          to: { height: 0 },
        },
        'slide-in-right': {
          '0%': { transform: 'translateX(calc(100% * var(--dir-sign, 1)))' },
          '100%': { transform: 'translateX(0)' },
        },
        'slide-in-left': {
          '0%': { transform: 'translateX(calc(-100% * var(--dir-sign, 1)))' },
          '100%': { transform: 'translateX(0)' },
        },
        'slide-out-left': {
          '0%': { transform: 'translateX(0)' },
          '100%': { transform: 'translateX(calc(-100% * var(--dir-sign, 1)))' },
        },
        'slide-out-right': {
          '0%': { transform: 'translateX(0)' },
          '100%': { transform: 'translateX(calc(100% * var(--dir-sign, 1)))' },
        },
        'shortcut-shake': {
          '0%, 100%': { transform: 'translateX(0)' },
          '25%': { transform: 'translateX(-3px)' },
          '75%': { transform: 'translateX(3px)' },
        },
        /** Named distinctly: `blink` is already taken by keyframes in style.css. */
        'logo-blink': {
          '0%, 100%': { opacity: '1' },
          '50%': { opacity: '0' },
        },
        'refresh-link-spin': {
          from: { transform: 'rotate(0deg)' },
          to: { transform: 'rotate(360deg)' },
        },
        'reset-spin': {
          from: { transform: 'rotate(0deg)' },
          to: { transform: 'rotate(-360deg)' },
        },
      },
      animation: {
        'fade-in': 'fadeIn 200ms cubic-bezier(0.23, 1, 0.32, 1) forwards',
        'accordion-down': 'accordion-down 0.2s ease-out',
        'accordion-up': 'accordion-up 0.2s ease-out',
        'slide-in-right': 'slide-in-right 300ms cubic-bezier(0.25, 0.1, 0.25, 1)',
        'slide-in-left': 'slide-in-left 300ms cubic-bezier(0.25, 0.1, 0.25, 1)',
        'slide-out-left': 'slide-out-left 300ms cubic-bezier(0.25, 0.1, 0.25, 1)',
        'slide-out-right': 'slide-out-right 300ms cubic-bezier(0.25, 0.1, 0.25, 1)',
        'shortcut-shake': 'shortcut-shake 0.25s ease-in-out',
        'logo-blink': 'logo-blink 3s infinite',
        'refresh-link-spin': 'refresh-link-spin 300ms cubic-bezier(0.23, 1, 0.32, 1)',
        /** One full turn of a rotate or refresh icon, as long as its button holds disabled. */
        'rotate-once': 'refresh-link-spin 1s cubic-bezier(0.23, 1, 0.32, 1)',
        'reset-spin': 'reset-spin 300ms cubic-bezier(0.23, 1, 0.32, 1)',
      },
    },
  },
  plugins: [
    // tailwindcss-radix is gone: its addVariant call produces nothing under Tailwind v4, and
    // Radix sets the same attributes it keyed off, so callers use `data-[state=open]:` and
    // `data-[disabled]:` directly. Its last caller was a table mockup nothing rendered, removed
    // with this upgrade rather than migrated.
    //
    // tailwindcss-animate is not listed here: the published preset above registers it, and
    // Tailwind runs a plugin once per registration, so naming it again would emit every
    // `animate-in`/`fade-in-*` utility twice.
    // require('@tailwindcss/typography'),
  ],
};
