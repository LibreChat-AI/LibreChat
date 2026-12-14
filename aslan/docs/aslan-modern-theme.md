# Aslan Modern theme

The Aslan Modern theme applies the existing Aslan brand system to LibreChat through native deployment configuration. It does not change agent definitions, model specs, handoffs, tools, authorization, persistence, or stored conversations.

## Apply

Merge the `interface` block from `aslan/config/aslan-modern-theme.yaml` into the deployment's `librechat.yaml`, preserving all endpoint, agent, model-spec, search, and secret configuration. The block supplies:

- Dark and light semantic color palettes derived from the Aslan brand guide
- Helvetica Neue display/body typography with system fallbacks
- System monospace for compact technical labels, avoiding an external font dependency
- Subtle borders, corner radii, shadows, control sizing, and motion
- Filled auth fields whose floating labels blend seamlessly at rest and on focus
- The native dot-grid welcome backdrop
- The Aslan horizontal lockup and social icon
- Footer links below the composer and author labels always shown for specialist clarity

The supplied logo URLs reference these source files, which are copied into `client/dist/assets` by the normal frontend build:

- `client/public/assets/aslan-logo.svg`
- `client/public/assets/aslan-avatar.svg`
- `client/public/assets/aslan-horizontal-lockup.svg`
- `client/public/assets/aslan-social-icon.png`
- `client/public/assets/aslan-mission-avatar.png`
- `client/public/assets/aslan-agent-avatar.png`

Set the Aslan Platform model spec's `iconURL` to `/assets/aslan-agent-avatar.png` so the landing and selector use the same circular avatar as agent messages. The separate `aslan-avatar.svg` remains available as a padded full-body lion variant.

For the small avatar beside agent messages and handoffs, upload `aslan-agent-avatar.png` through each agent's native avatar setting. It preserves the inner artwork from the original Mission Planner mark at `Aslan-Protects/mission-planning-chat/public/214855483.png`, but removes the square frame and places it in a dark circular medallion with a brand-orange outer ring. The unmodified source is retained as `aslan-mission-avatar.png`.

The SVGs use Aslan orange `#FF4A0E` so the same lockup remains visible in both light and dark modes. The source assets came from `/Users/msee/Downloads/Aslan-Branding`; the bundle is not modified.

## Brand notes

All color values come from the brand guide rather than the live frontend tokens. The guide's base-200 swatch duplicates base 100 (`#EDE9E5`), so the theme preserves that documented value instead of the implementation's alternate mid-tone. Full-strength orange is used for fills and emphasis; small light-mode links use Base 400 for accessible contrast instead of introducing a non-guide dark orange. High-contrast mode remains a separate accessibility choice and is not replaced by this theme.

No mesh-terrain or video assets are enabled in this pass. Native components, layouts, and reduced-motion behavior stay intact.

## Verify

```sh
node --test aslan/scripts/aslan-modern-theme.test.mjs
docker compose config -q
```

Then check light, dark, and high-contrast modes, mobile and desktop layouts, keyboard focus, reduced motion, and the native Aslan Platform research, mission, approval, and persona workflows.

## Roll back

Revert the branding-only commit and restore the deployment's previous `librechat.yaml`, then restart LibreChat. No data or agent migration is involved. Agent avatar uploads are runtime presentation data; reset them through the native agent settings if they also need to be rolled back.
