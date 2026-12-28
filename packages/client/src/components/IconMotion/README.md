# Action icon motion

`IconMotion` mounts once at the application boundary. Icons are static by default.
Only the sidebar rail, drawer navigation and portaled account and Help menus declare
`data-icon-motion-scope`. Portals need their own scope; a trigger's scope does not
carry into its popup. Removing a scope cancels its active animations.

Canonical Lucide SVGs retain their paths, sizes, colors, accessible names and
interactive hosts. Custom glyphs select a recipe with `data-icon-motion`, which
does not enable motion outside a scope. Use `off` to veto motion inside a scope.
`ActionIcon` redraws Projects, Automations, Insights, Prompts and MCP with the
same artwork cut into parts; they keep their Lucide class and select a recipe by
their own `data-icon-motion` name, so a plain Lucide copy of the glyph stays still.

The recipe registry is an explicit list of moving SVG parts. Its selectors refer
to the installed Lucide 0.528 artwork. Check those selectors, and the drawings in
`ActionIcon`, when updating Lucide. Do not add a fallback animation for unknown
graphics. Model-provider logos, status indicators, loading spinners, individual
folder icons, overflow dots and disclosure chevrons remain static. The usage
gauge, account avatar and overflow menus stay static. State feedback such as Copy
to Check is not hover motion: `MorphIcon` morphs it on every surface, and reduced
motion swaps it instantly.

## Motion language

- Small movements inside a stable icon; no loops.
- Recipes animate `transform` and `strokeDashoffset`. Sidebar, account and Help
  movements never change opacity, color or brightness.
- A `held` part (Projects, Skills, Automations, Insights, Prompts, MCP) springs to
  a pose and stays while the pointer does. Entering and leaving each spring forward
  from wherever the part is, so the way back starts at once.
- A `once` part (New chat, Chats, Agents, Bookmarks, Marketplace, Exhibits) plays
  to its end even when the pointer leaves first, and ends as it rests.
- Every other part returns to rest by itself and runs backwards from its current
  playhead when the pointer leaves early.
- Fine-pointer hover only (`(hover: hover) and (pointer: fine)` with non-touch pointer).
  Keyboard focus (`Tab` / `:focus-visible`), keyboard activation (`Enter` / `Space`), and touch
  interactions stay immediate and static so focus feedback and taps remain responsive apart from
  hover. A press during a fine-pointer hover changes nothing.
- Transform origins use SVG view-box coordinates applied statically on the target element (and
  restored on cleanup) rather than animated per frame. No custom frame loop, timer, React hover
  state or per-icon hooks; icons stay static if WAAPI is unavailable or rejects a keyframe
  property.
- Reduced motion suppresses motion and cancels any active effect immediately.
- Disable, detach, change glyph, hide the document, or blur the window: cancel
  affected effects. Each active control observes only its own subtree and non-subtree ancestor chain
  (never `document.documentElement` with `subtree: true`), and disconnects immediately on disposal
  or once nothing is left to move, hold or reverse.

The New chat, Chats, Projects, Agents, Skills and Bookmarks movements follow
[lucide-animated](https://github.com/pqoqubbw/icons) (MIT).

## Verification

Controller tests cover delegation, fine-pointer hover vs touch and keyboard modality, held and
play-once movements, scoped
observer isolation and cleanup, static transform-origin restoration, interruption, nested controls,
reduced motion, disabled/detached controls, state swaps, portals, WAAPI fallback and cleanup.
Check native animation playback in the running application as well: jsdom tests
cannot prove browser interpolation or subjective motion quality.
