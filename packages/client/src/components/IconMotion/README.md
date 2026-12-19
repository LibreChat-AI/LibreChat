# Action icon motion

Two layers, one per surface:

- **Sidebar** (`sidebar.css`, `useIconActivate`): the desktop rail, the search field and the
  mobile drawer's header, Marketplace row and page list declare `data-sidebar-motion="on"`.
  Their icons render through the app's `SidebarIcon`, which marks them `data-sidebar-icon`.
  Hover (fine pointer) and `:focus-visible` move parts of the glyph over 160 ms in and 140 ms
  out with `cubic-bezier(0.22, 1, 0.36, 1)`, on `transform` and `opacity` only. When a section
  becomes the current one after mount, `useIconActivate` sets `data-sidebar-icon-pulse` for a
  single out-and-back of at most 200 ms; mounting already current never plays it. Reduced motion
  keeps every glyph still. The same glyphs shown anywhere else (empty states, headers, menus)
  stay static.
- **Menus** (`IconMotion`, `recipes.ts`): the WAAPI controller below. It mounts once at the
  application boundary; icons are static by default and only the account and Help menu popups
  declare `data-icon-motion-scope`. Portals need their own scope; a trigger's scope does not
  carry into its popup. Removing a scope cancels its active animations.
  Canonical Lucide SVGs retain their paths, sizes, colors, accessible names and
  interactive hosts. Custom glyphs select a recipe with `data-icon-motion`, which
  does not enable motion outside a scope. Use `off` to veto motion inside a scope.
  `ActionIcon` adds a writing stroke to the new-chat pencil, hidden at rest.
  Brain flexes its canonical folds without extra particles. MCP slides its inner link
  and connected outer bands apart along their diagonal, then gently seats them again.
  Workflow relays a hand-off: the first node dips, the connector dims while it crosses, the second node dips and both settle.

The recipe registry is an explicit list of moving SVG parts. Its selectors refer
to the installed Lucide 0.528 artwork. Check those selectors when updating Lucide.
Do not add a fallback animation for unknown graphics. Model-provider logos, status
indicators, loading spinners, individual folder icons, overflow dots and disclosure
chevrons remain static. Overflow menus opt out. State feedback
such as Copy to Check is not hover motion: `MorphIcon` morphs it on every surface, and
reduced motion swaps it instantly.

## Motion language

- Stable silhouette, small internal movement, no loops or elastic bounce.
- One gesture per entry: 420 ms for a simple movement, 480-1100 ms for navigation.
  Each movement eases in and out independently; the overall timeline stays linear.
- Outbound movement reverses the current playhead at the same speed. Completed
  gestures that already returned to rest are removed immediately.
  Recipes declare `endsAtRest` for equivalent poses such as a complete turn.
- Fine-pointer hover only (`(hover: hover) and (pointer: fine)` with non-touch pointer).
  Keyboard focus (`Tab` / `:focus-visible`), keyboard activation (`Enter` / `Space`), and touch
  interactions stay immediate and static so focus feedback and taps remain responsive apart from
  hover. Pointer press during an active fine-pointer hover preserves the gesture's speed.
- Transform origins use SVG view-box coordinates applied statically on the target element (and
  restored on cleanup) rather than animated per frame. Most recipes animate only `transform` and
  `opacity` (`writing`, `custom-edit`, `log-out`, `bookmark`, `shield-check`, and `git-fork` stem
  use transform/opacity equivalents). Three isolated path-morph recipes remain where affine
  transforms would break connected seam geometry or compound-path anchoring: `brain` (connected lobe
  arcs), `copy-compound` (`MorphIcon` single merged path), and `git-fork`'s curved crossbar.
  No custom frame loop, timer, React hover state or per-icon hooks; icons stay static if WAAPI is
  unavailable or rejects a keyframe property.
- Reduced motion suppresses motion and cancels any active effect immediately.
- Disable, detach, change glyph, hide the document, or blur the window: cancel
  affected effects. Each active control observes only its own subtree and non-subtree ancestor chain
  (never `document.documentElement` with `subtree: true`), and disconnects immediately on disposal
  or once a `returnsToRest` gesture completes.

WAAPI coverage is limited to the account and Help menus. Message actions, composer
controls, tool pickers, header overflow menus, dialogs and other surfaces have no
animation scope.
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

Controller tests cover delegation, fine-pointer hover vs touch and keyboard modality, scoped
observer isolation and cleanup, static transform-origin restoration, interruption, nested controls,
reduced motion, disabled/detached controls, state swaps, portals, WAAPI fallback and cleanup.
Check native animation playback in the running application as well: jsdom tests
cannot prove browser interpolation or subjective motion quality.
