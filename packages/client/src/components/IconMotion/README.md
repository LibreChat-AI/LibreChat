# Navigation icon motion

The sidebar rail, navigation search, drawer navigation and portaled account and Help menus
opt in with `data-icon-motion-scope`. The same glyphs in panel lists, headers, dialogs
and other unmarked surfaces stay static. Keep panel disclosures instantaneous and retain
hover colors, focus indicators, loading feedback and panel transitions.

## Motion language

- One 360 ms gesture per fine-pointer entry. Parts share a clock and can use different
  windows within it. Each returns to its starting pose, even while the pointer stays put.
- For example, the chat bubbles answer each other, the robot blinks and the store door
  swings inward. Transform only the artwork so the control and label never move.
- Recipes target the installed Lucide 0.528 SVG parts. Check their order when updating
  Lucide. The custom gear names its own recipe. The account and usage buttons name
  theirs so a photo, initials or a gauge can respond without changing the shared components.
  Unknown graphics get no fallback animation.
- Leaving mid-gesture reverses the current playhead. Re-entry during reversal reuses it.
  Completion releases the animations and observer. Pressing a hovered control never
  delays the action or changes playback speed.
- Require `(hover: hover) and (pointer: fine)` and a non-touch pointer. Keyboard focus,
  keyboard activation and touch do not start motion. Reduced motion cancels active
  effects immediately. Missing Web Animations support leaves the controls static.
- Apply SVG transform origins once and restore them on cleanup. Each active control
  observes its own subtree and the direct ancestor chain only. Disable, detach, glyph
  changes, document hiding and window blur cancel affected effects.

## Verification

Run the controller tests, then check native playback in the app. Exercise rapid
exit and re-entry, the account and Help portals, reduced motion, keyboard navigation
and a touch viewport. Check both the Projects navigation icon and a project row to
confirm that only the navigation icon moves.
