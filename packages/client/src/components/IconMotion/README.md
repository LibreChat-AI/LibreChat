# Action icon motion

`IconMotion` mounts once at the application boundary. Icons are static by default.
Only the sidebar, account/Help menus, and dedicated Temporary Chat button declare
`data-icon-motion-scope`. Portals need their own scope; a trigger's scope does not
carry into its popup. Removing a scope cancels its active animations.
Canonical Lucide SVGs retain their paths, sizes, colors, accessible names and
interactive hosts. Custom glyphs select a recipe with `data-icon-motion`, which
does not enable motion outside a scope. Use `off` to veto motion inside a scope.
`ActionIcon` adds a writing stroke to the new-chat pencil, hidden at rest.
Brain flexes its canonical folds without extra particles. MCP slides its inner link
and connected outer bands apart along their diagonal, then gently seats them again.

The recipe registry is an explicit list of moving SVG parts. Its selectors refer
to the installed Lucide 0.528 artwork. Check those selectors when updating Lucide.
Do not add a fallback animation for unknown graphics. Model-provider logos, status
indicators, loading spinners, individual folder icons, overflow dots and disclosure
chevrons remain static. Sidebar search and overflow menus opt out. State feedback
such as Copy to Check switches instantly through MorphIcon's static endpoint mode.

## Motion language

- Stable silhouette, small internal movement, no loops or elastic bounce.
- One gesture per entry: 420 ms for a simple movement, 480-1100 ms for navigation.
  Each movement eases in and out independently; the overall timeline stays linear.
- Outbound movement reverses the current playhead at the same speed. Completed
  gestures that already returned to rest are removed immediately.
  Recipes declare `endsAtRest` for equivalent poses such as a complete turn.
- Pointer press and keyboard activation preserve the gesture's speed. Hover and visible keyboard focus have independent ownership.
- Transform origins use SVG view-box coordinates. Transforms and opacity do not
  change layout. Bookmark uses native path interpolation with a fixed top edge.
  No custom frame loop, timer, React hover state or per-icon hooks.
- Reduced motion suppresses motion and cancels any active effect immediately.
- Disable, detach, change glyph, hide the document, or blur the window: cancel
  affected effects. Observers only exist while controls are engaged or returning.

Coverage is limited to sidebar navigation and panel controls, account and Help
menus, and the Temporary Chat button. Message actions, composer controls, tool
pickers, header overflow menus, dialogs and other surfaces have no animation scope.
Marketplace tiles turn around their own centers in a clockwise sequence, then
settle back into the same grid. Temporary Chat tips its hat and winks one lens.
Account and Help menus use 950-1100 ms gestures: an opening archive lid, separating
file sheets, typing keys, a turning gear and buoy spokes, a balancing scale, and a
reaffirming check. The logout arrow extends from its fixed tail. Icon frames and
disclosure chevrons stay still; the scale pans follow the beam while staying upright.

## Reference and limits

Discord's first-party engineering discussion documents the cost of hidden
animations and direct interaction feedback:
https://discord.com/blog/how-discord-achieves-native-ios-performance-with-react-native

That article does not publish icon timelines. Our choreography and timings are
original; they are not claimed to reproduce measured Discord icon animations.

## Verification

Controller tests cover delegation, interruption, nested controls, keyboard press,
reduced motion, disabled/detached controls, state swaps, portals and cleanup.
Check native animation playback in the running application as well: jsdom tests
cannot prove browser interpolation or subjective motion quality.
