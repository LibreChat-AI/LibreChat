import type { IThemeAppearance, ThemeDefinition, IThemeRGB } from 'librechat-data-provider';

/**
 * Saudi National Bank theme, built from the SNB × Arabot Design System (DESIGN.md v1.1.0).
 * Each comment names the DESIGN.md token a value comes from. Roles DESIGN.md has no token for
 * are marked "derived" with the token they step from.
 *
 * Light mode follows the `colors:` block. Dark mode follows the "Dark theme [Proposed]" mapping
 * derived from Forest Green, which DESIGN.md marks as awaiting SNB Brand sign-off.
 *
 * Both maps are complete, so nothing falls back to the LibreChat palette. Every text pair meets
 * WCAG AA and every control boundary 3:1; `snb.spec.ts` pins the light chart colours, which hold
 * the official palette even where Lime, Lemon and Peach miss the 3:1 mark floor.
 */

export const snbLightTheme: IThemeRGB = {
  // Text colors
  'rgb-text-primary': '3 70 56', // #034638 (text-heading / forest-green)
  'rgb-text-secondary': '66 85 99', // #425563 (text-body / slate)
  'rgb-text-secondary-alt': '66 85 99', // #425563 (text-body / slate)
  'rgb-text-tertiary': '86 101 110', // #56656E (text-muted)
  'rgb-text-muted': '86 101 110', // #56656E (text-muted)
  'rgb-badge-label': '86 101 110', // #56656E (text-muted)
  'rgb-text-warning': '138 83 0', // #8A5300 (warning)
  'rgb-text-destructive': '180 35 24', // #B42318 (error)
  'rgb-shimmer-base': '3 70 56', // #034638 (text-heading, matching text-primary)
  'rgb-shimmer-dip': '117 135 132', // #758784 (border-strong)

  // Link and accent colors
  'rgb-link': '0 106 82', // #006A52 (link / dark-green)
  'rgb-link-hover': '3 70 56', // #034638 (link-hover / forest-green)
  'rgb-link-visited': '66 85 99', // #425563 (derived: slate, apart from the unvisited link)
  'rgb-link-prose': '0 106 82', // #006A52 (link)
  'rgb-accent-primary': '0 106 82', // #006A52 (action)
  'rgb-accent-primary-hover': '3 70 56', // #034638 (action-hover)

  // Ring colors
  'rgb-ring-primary': '0 106 82', // #006A52 (focus-ring)
  'rgb-focus-outline': '0 106 82', // #006A52 (focus-ring)
  'rgb-focus-control': '0 106 82', // #006A52 (focus-ring)

  // Header colors
  'rgb-header-primary': '255 255 255', // #FFFFFF (surface)
  'rgb-header-hover': '233 239 238', // #E9EFEE (surface-muted)
  'rgb-header-button-hover': '233 239 238', // #E9EFEE (surface-muted)

  // Surface colors
  'rgb-surface-active': '227 240 235', // #E3F0EB (surface-selected)
  'rgb-surface-active-alt': '227 240 235', // #E3F0EB (surface-selected)
  'rgb-surface-hover': '233 239 238', // #E9EFEE (surface-muted)
  'rgb-surface-hover-alt': '227 240 235', // #E3F0EB (surface-selected)
  'rgb-surface-pressed': '214 231 224', // #D6E7E0 (derived: one step darker than surface-selected)
  'rgb-surface-composer-hover': '233 239 238', // #E9EFEE (surface-muted)
  'rgb-surface-primary': '255 255 255', // #FFFFFF (surface)
  'rgb-chart-widget-surface': '255 255 255', // #FFFFFF (surface)
  'rgb-chart-widget-stroke': '213 223 221', // #D5DFDD (border-subtle)
  'rgb-surface-primary-alt': '242 245 245', // #F2F5F5 (background, the page canvas)
  'rgb-surface-primary-contrast': '233 239 238', // #E9EFEE (surface-muted)
  'rgb-surface-secondary': '242 245 245', // #F2F5F5 (background)
  'rgb-surface-secondary-alt': '233 239 238', // #E9EFEE (surface-muted)
  'rgb-surface-tertiary': '233 239 238', // #E9EFEE (surface-muted)
  'rgb-surface-tertiary-alt': '255 255 255', // #FFFFFF (surface)
  'rgb-surface-dialog': '255 255 255', // #FFFFFF (surface)
  'rgb-dialog-title': '3 70 56', // #034638 (text-heading)
  'rgb-surface-overlay': '1 31 25', // #011F19 (scrim, drawn at the scrim opacity)
  'rgb-surface-media-overlay': '1 31 25', // #011F19 (scrim)
  'rgb-text-on-media': '255 255 255', // #FFFFFF (text-on-inverse)
  'rgb-surface-media-chip': '255 255 255', // #FFFFFF (surface)
  'rgb-surface-submit': '0 106 82', // #006A52 (action / chat-send-button)
  'rgb-surface-submit-hover': '3 70 56', // #034638 (action-hover)
  'rgb-surface-destructive': '180 35 24', // #B42318 (error)
  'rgb-surface-destructive-hover': '143 28 19', // #8F1C13 (error-hover)
  'rgb-surface-chat': '255 255 255', // #FFFFFF (surface)
  'rgb-surface-code': '233 239 238', // #E9EFEE (surface-muted, "code or read-only blocks")
  'rgb-surface-code-body': '255 255 255', // #FFFFFF (surface)
  'rgb-surface-code-inline': '233 239 238', // #E9EFEE (surface-muted, apart from the user bubble)
  'rgb-prose-bullet': '117 135 132', // #758784 (border-strong)
  'rgb-prose-quote-bar': '117 135 132', // #758784 (border-strong)
  'rgb-surface-qr': '255 255 255', // #FFFFFF (surface)
  'rgb-surface-inverted': '3 70 56', // #034638 (surface-inverse)
  'rgb-surface-inverted-hover': '1 54 43', // #01362B (action-pressed)
  'rgb-surface-inverted-pressed': '1 54 43', // #01362B (action-pressed)
  'rgb-button-primary': '0 106 82', // #006A52 (action)
  'rgb-button-primary-hover': '3 70 56', // #034638 (action-hover)
  'rgb-text-inverted': '255 255 255', // #FFFFFF (on-action)
  'rgb-surface-fixed': '255 255 255', // #FFFFFF (surface, same in light and dark)
  'rgb-surface-fixed-hover': '233 239 238', // #E9EFEE (surface-muted, same in light and dark)
  'rgb-text-fixed': '3 70 56', // #034638 (forest-green, same in light and dark)

  // Border colors
  'rgb-border-light': '213 223 221', // #D5DFDD (border-subtle)
  'rgb-border-medium': '213 223 221', // #D5DFDD (border-subtle)
  'rgb-border-medium-alt': '213 223 221', // #D5DFDD (border-subtle)
  'rgb-border-heavy': '117 135 132', // #758784 (border-strong)
  'rgb-drawer-edge': '242 245 245', // #F2F5F5 (background, the drawer's own fill)
  'rgb-border-xheavy': '117 135 132', // #758784 (border-strong)
  'rgb-border-destructive': '180 35 24', // #B42318 (error)
  'rgb-border-control': '117 135 132', // #758784 (border-strong, every control boundary)
  'rgb-border-field-focus': '0 106 82', // #006A52 (focus-ring)
  'rgb-focus-subtle': '0 106 82', // #006A52 (focus-ring)
  'rgb-field-fill': '255 255 255', // #FFFFFF (surface)
  'rgb-field-text': '3 70 56', // #034638 (text-heading)
  'rgb-surface-tooltip': '3 70 56', // #034638 (surface-inverse, which holds the tooltip)
  'rgb-text-tooltip': '255 255 255', // #FFFFFF (text-on-inverse)
  'rgb-alert-error-fill': '253 236 234', // #FDECEA (error-container)
  'rgb-alert-error-border': '242 189 182', // #F2BDB6 (derived: error at 25% over error-container)
  // Layering roles
  'rgb-surface-canvas': '242 245 245', // #F2F5F5 (background)
  'rgb-surface-user-message': '227 240 235', // #E3F0EB (surface-selected, the chat-accent tint)
  'rgb-surface-card': '255 255 255', // #FFFFFF (surface)
  'rgb-surface-card-hover': '242 245 245', // #F2F5F5 (background)
  'rgb-surface-nav-hover': '233 239 238', // #E9EFEE (surface-muted)
  'rgb-surface-nav-selected': '227 240 235', // #E3F0EB (surface-selected)
  'rgb-surface-tab-selected': '227 240 235', // #E3F0EB (surface-selected)
  'rgb-surface-menu': '255 255 255', // #FFFFFF (surface)
  'rgb-surface-popover': '255 255 255', // #FFFFFF (surface)
  'rgb-border-menu': '213 223 221', // #D5DFDD (border-subtle)
  'rgb-surface-composer': '255 255 255', // #FFFFFF (surface, chat-composer)
  'rgb-surface-search': '255 255 255', // #FFFFFF (surface)
  'rgb-surface-sidebar': '242 245 245', // #F2F5F5 (background)
  'rgb-surface-disabled': '228 233 232', // #E4E9E8 (surface-disabled)
  'rgb-text-disabled': '86 101 110', // #56656E (text-disabled, which aliases text-muted)
  'rgb-border-disabled': '213 223 221', // #D5DFDD (border-subtle)

  // Status colors
  'rgb-status-success': '59 115 0', // #3B7300 (success)
  'rgb-status-success-subtle': '238 246 218', // #EEF6DA (success-container)
  'rgb-status-success-border': '185 217 138', // #B9D98A (derived: success at 35% over success-container)
  'rgb-status-success-strong': '59 115 0', // #3B7300 (success)
  'rgb-status-info': '66 85 99', // #425563 (info / slate)
  'rgb-status-info-subtle': '235 239 242', // #EBEFF2 (info-container)
  'rgb-status-info-border': '195 205 213', // #C3CDD5 (derived: slate at 25% over info-container)
  'rgb-status-info-strong': '66 85 99', // #425563 (info / slate)
  'rgb-status-warning': '138 83 0', // #8A5300 (warning)
  'rgb-status-warning-subtle': '255 244 217', // #FFF4D9 (warning-container)
  'rgb-status-warning-border': '240 208 143', // #F0D08F (derived: warning at 30% over warning-container)
  'rgb-status-warning-strong': '138 83 0', // #8A5300 (warning)
  'rgb-status-error': '180 35 24', // #B42318 (error)
  'rgb-status-error-subtle': '253 236 234', // #FDECEA (error-container)
  'rgb-status-error-border': '242 189 182', // #F2BDB6 (derived: error at 25% over error-container)
  'rgb-status-error-strong': '180 35 24', // #B42318 (error)
  'rgb-status-neutral': '46 61 72', // #2E3D48 (on-info-container)
  'rgb-status-neutral-subtle': '233 239 238', // #E9EFEE (surface-muted)
  'rgb-status-neutral-border': '213 223 221', // #D5DFDD (border-subtle)
  'rgb-status-verified': '0 106 82', // #006A52 (action)
  'rgb-text-on-status': '255 255 255', // #FFFFFF (on-action / on-error)

  // Brand colors
  'rgb-brand-purple': '0 106 82', // #006A52 (dark-green; SNB has no purple)
  'rgb-avatar-fill': '0 106 82', // #006A52 (chat-accent)
  'rgb-avatar-text': '255 255 255', // #FFFFFF (on-action)
  'rgb-avatar-placeholder': '233 239 238', // #E9EFEE (surface-muted)
  'rgb-avatar-edge': '213 223 221', // #D5DFDD (border-subtle)
  'rgb-illustration-subtle': '197 232 108', // #C5E86C (lemon-green)
  'rgb-illustration': '132 189 0', // #84BD00 (lime-green)
  'rgb-illustration-strong': '0 106 82', // #006A52 (dark-green)
  'rgb-scrollbar-thumb': '1 31 25', // #011F19 (scrim colour, drawn at the stock alpha)
  'rgb-page-canvas': '242 245 245', // #F2F5F5 (background)
  'rgb-select-fill': '255 255 255', // #FFFFFF (surface)
  'rgb-select-edge': '117 135 132', // #758784 (border-strong)
  'rgb-button-neutral-border': '3 70 56', // #034638 (forest-green, drawn at the stock 10% alpha)
  'rgb-button-neutral-text': '3 70 56', // #034638 (text-heading, matching text-primary)
  'rgb-button-neutral-hover': '233 239 238', // #E9EFEE (surface-muted, matching surface-hover)
  'rgb-link-inline': '0 106 82', // #006A52 (link)
  'rgb-toast-edge': '66 85 99', // #425563 (slate)
  'rgb-stroke-ink': '1 31 25', // #011F19 (scrim colour, drawn at the stock alpha)
  'rgb-file-document': '66 85 99', // #425563 (slate)
  'rgb-file-sheet': '59 115 0', // #3B7300 (success)
  'rgb-file-code': '138 83 0', // #8A5300 (warning)
  'rgb-file-artifact': '3 70 56', // #034638 (forest-green)
  'rgb-file-audio': '0 106 82', // #006A52 (dark-green)
  'rgb-file-video': '166 64 52', // #A64034 (derived: peach deepened to hold the white ink)
  'rgb-file-generic': '86 101 110', // #56656E (text-muted)
  'rgb-file-ink': '255 255 255', // #FFFFFF (on-action)

  // Code syntax
  'rgb-syntax-text': '3 70 56', // #034638 (text-heading)
  'rgb-syntax-comment': '86 101 110', // #56656E (text-muted)
  'rgb-syntax-meta': '66 85 99', // #425563 (slate)
  'rgb-syntax-builtin': '138 83 0', // #8A5300 (warning)
  'rgb-syntax-keyword': '0 106 82', // #006A52 (dark-green)
  'rgb-syntax-string': '59 115 0', // #3B7300 (success, the deep lime step)
  'rgb-syntax-attr': '166 64 52', // #A64034 (derived: peach deepened to AA)
  'rgb-syntax-title': '46 61 72', // #2E3D48 (on-info-container)

  // Series
  'rgb-series-1': '0 106 82', // #006A52 (chart-1 / dark-green)
  'rgb-series-2': '132 189 0', // #84BD00 (chart-2 / lime-green)
  'rgb-series-3': '66 85 99', // #425563 (chart-3 / slate)
  'rgb-series-4': '223 119 107', // #DF776B (chart-4 / peach)
  'rgb-series-5': '197 232 108', // #C5E86C (chart-5 / lemon-green)
  'rgb-series-6': '3 70 56', // #034638 (chart-6 / forest-green)
  'rgb-series-7': '117 135 132', // #758784 (derived: border-strong, past DESIGN.md's six slots)
  'rgb-series-8': '86 101 110', // #56656E (derived: text-muted, past DESIGN.md's six slots)
  'rgb-category-icon-1': '66 85 99', // #425563 (slate, follows text-secondary)
  'rgb-category-icon-2': '66 85 99', // #425563 (slate, follows text-secondary)
  'rgb-category-icon-4': '66 85 99', // #425563 (slate, follows text-secondary)
  'rgb-category-icon-5': '66 85 99', // #425563 (slate, follows text-secondary)
  'rgb-category-icon-6': '66 85 99', // #425563 (slate, follows text-secondary)
  'rgb-category-icon-7': '66 85 99', // #425563 (slate, follows text-secondary)

  // Switch
  /** Lightened from border-strong so the off track holds 3:1 against both the white thumb and
   *  the Forest Green checked fill. */
  'rgb-switch-unchecked': '125 143 140', // #7D8F8C (derived: border-strong, one step lighter)
  'rgb-switch-thumb': '255 255 255', // #FFFFFF (surface)
  'rgb-checkbox-fill': '255 255 255', // #FFFFFF (surface)

  // Table
  'rgb-table-header-text': '3 70 56', // #034638 (text-heading)
  'rgb-table-header-fill': '233 239 238', // #E9EFEE (surface-muted, table headers)

  // Presentation
  'rgb-presentation': '255 255 255', // #FFFFFF (surface)
};

export const snbDarkTheme: IThemeRGB = {
  // Text colors
  'rgb-text-primary': '255 255 255', // #FFFFFF (dark text-heading)
  'rgb-text-secondary': '213 227 223', // #D5E3DF (dark text-body)
  'rgb-text-secondary-alt': '213 227 223', // #D5E3DF (dark text-body)
  'rgb-text-tertiary': '169 195 187', // #A9C3BB (dark text-muted)
  'rgb-text-muted': '169 195 187', // #A9C3BB (dark text-muted)
  'rgb-badge-label': '169 195 187', // #A9C3BB (dark text-muted)
  'rgb-text-warning': '242 183 91', // #F2B75B (dark warning)
  'rgb-text-destructive': '255 138 122', // #FF8A7A (dark error)
  'rgb-shimmer-base': '255 255 255', // #FFFFFF (dark text-heading, matching text-primary)
  'rgb-shimmer-dip': '111 156 144', // #6F9C90 (dark border-strong)

  // Link and accent colors
  'rgb-link': '197 232 108', // #C5E86C (dark link / lemon-green)
  'rgb-link-hover': '226 244 182', // #E2F4B6 (derived: lemon-green lightened)
  'rgb-link-visited': '201 220 214', // #C9DCD6 (text-on-inverse-muted, apart from the unvisited link)
  'rgb-link-prose': '197 232 108', // #C5E86C (dark link / lemon-green)
  'rgb-accent-primary': '132 189 0', // #84BD00 (dark action / lime-green)
  'rgb-accent-primary-hover': '166 214 51', // #A6D633 (derived: lime-green lightened)

  // Ring colors
  'rgb-ring-primary': '197 232 108', // #C5E86C (dark focus-ring / lemon-green)
  'rgb-focus-outline': '197 232 108', // #C5E86C (dark focus-ring / lemon-green)
  'rgb-focus-control': '197 232 108', // #C5E86C (dark focus-ring / lemon-green)

  // Header colors
  'rgb-header-primary': '2 51 40', // #023328 (dark surface)
  'rgb-header-hover': '10 65 52', // #0A4134 (dark surface-muted)
  'rgb-header-button-hover': '10 65 52', // #0A4134 (dark surface-muted)

  // Surface colors
  'rgb-surface-active': '9 68 56', // #094438 (dark surface-selected)
  'rgb-surface-active-alt': '9 68 56', // #094438 (dark surface-selected)
  'rgb-surface-hover': '10 65 52', // #0A4134 (dark surface-muted)
  'rgb-surface-hover-alt': '9 68 56', // #094438 (dark surface-selected)
  'rgb-surface-pressed': '16 82 68', // #105244 (derived: one step lighter than dark surface-selected)
  'rgb-surface-composer-hover': '9 68 56', // #094438 (dark surface-selected)
  'rgb-surface-primary': '2 51 40', // #023328 (dark surface)
  'rgb-chart-widget-surface': '2 51 40', // #023328 (dark surface)
  'rgb-chart-widget-stroke': '30 84 70', // #1E5446 (dark border-subtle)
  'rgb-surface-primary-alt': '1 36 29', // #01241D (dark background, the page canvas)
  'rgb-surface-primary-contrast': '10 65 52', // #0A4134 (dark surface-muted)
  'rgb-surface-secondary': '1 36 29', // #01241D (dark background)
  'rgb-surface-secondary-alt': '10 65 52', // #0A4134 (dark surface-muted)
  'rgb-surface-tertiary': '10 65 52', // #0A4134 (dark surface-muted)
  'rgb-surface-tertiary-alt': '2 51 40', // #023328 (dark surface)
  'rgb-surface-dialog': '2 51 40', // #023328 (dark surface)
  'rgb-dialog-title': '255 255 255', // #FFFFFF (dark text-heading)
  'rgb-surface-overlay': '0 0 0', // #000000 (derived: the scrim deepened to read over a dark page)
  'rgb-surface-media-overlay': '0 0 0', // #000000 (derived: the scrim deepened to read over a dark page)
  'rgb-text-on-media': '255 255 255', // #FFFFFF (text-on-inverse)
  'rgb-surface-media-chip': '0 0 0', // #000000 (derived: the stock dark chip)
  'rgb-surface-submit': '132 189 0', // #84BD00 (dark action / lime-green)
  'rgb-surface-submit-hover': '166 214 51', // #A6D633 (derived: lime-green lightened)
  'rgb-surface-destructive': '255 138 122', // #FF8A7A (dark error)
  'rgb-surface-destructive-hover': '255 168 156', // #FFA89C (derived: dark error lightened)
  'rgb-surface-chat': '2 51 40', // #023328 (dark surface)
  'rgb-surface-code': '10 65 52', // #0A4134 (dark surface-muted)
  'rgb-surface-code-body': '2 51 40', // #023328 (dark surface)
  'rgb-surface-code-inline': '16 82 68', // #105244 (derived: apart from the user bubble)
  'rgb-prose-bullet': '111 156 144', // #6F9C90 (dark border-strong)
  'rgb-prose-quote-bar': '111 156 144', // #6F9C90 (dark border-strong)
  'rgb-surface-qr': '255 255 255', // #FFFFFF (surface, a QR code needs a light ground)
  'rgb-surface-inverted': '132 189 0', // #84BD00 (dark action / lime-green)
  'rgb-surface-inverted-hover': '166 214 51', // #A6D633 (derived: lime-green lightened)
  'rgb-surface-inverted-pressed': '166 214 51', // #A6D633 (derived: lime-green lightened)
  'rgb-button-primary': '132 189 0', // #84BD00 (dark action / lime-green)
  'rgb-button-primary-hover': '166 214 51', // #A6D633 (derived: lime-green lightened)
  'rgb-text-inverted': '3 70 56', // #034638 (dark on-action / forest-green)
  'rgb-surface-fixed': '255 255 255', // #FFFFFF (surface, same in light and dark)
  'rgb-surface-fixed-hover': '233 239 238', // #E9EFEE (surface-muted, same in light and dark)
  'rgb-text-fixed': '3 70 56', // #034638 (forest-green, same in light and dark)

  // Border colors
  'rgb-border-light': '30 84 70', // #1E5446 (dark border-subtle)
  'rgb-border-medium': '30 84 70', // #1E5446 (dark border-subtle)
  'rgb-border-medium-alt': '30 84 70', // #1E5446 (dark border-subtle)
  'rgb-border-heavy': '111 156 144', // #6F9C90 (dark border-strong)
  'rgb-drawer-edge': '111 156 144', // #6F9C90 (dark border-strong, against the dimmed chat)
  'rgb-border-xheavy': '111 156 144', // #6F9C90 (dark border-strong)
  'rgb-border-destructive': '255 138 122', // #FF8A7A (dark error)
  'rgb-border-control': '111 156 144', // #6F9C90 (dark border-strong, every control boundary)
  'rgb-border-field-focus': '197 232 108', // #C5E86C (dark focus-ring / lemon-green)
  'rgb-focus-subtle': '197 232 108', // #C5E86C (dark focus-ring / lemon-green)
  'rgb-field-fill': '1 36 29', // #01241D (dark background)
  'rgb-field-text': '255 255 255', // #FFFFFF (dark text-heading)
  'rgb-surface-tooltip': '233 239 238', // #E9EFEE (derived: the inverse of the dark page)
  'rgb-text-tooltip': '3 70 56', // #034638 (forest-green on the light tooltip)
  'rgb-alert-error-fill': '77 30 26', // #4D1E1A (derived: dark error container)
  'rgb-alert-error-border': '143 28 19', // #8F1C13 (error-hover)
  // Layering roles
  'rgb-surface-canvas': '1 36 29', // #01241D (dark background)
  'rgb-surface-user-message': '9 68 56', // #094438 (dark surface-selected, the chat-accent tint)
  'rgb-surface-card': '2 51 40', // #023328 (dark surface)
  'rgb-surface-card-hover': '10 65 52', // #0A4134 (dark surface-muted)
  'rgb-surface-nav-hover': '10 65 52', // #0A4134 (dark surface-muted)
  'rgb-surface-nav-selected': '9 68 56', // #094438 (dark surface-selected)
  'rgb-surface-tab-selected': '9 68 56', // #094438 (dark surface-selected)
  'rgb-surface-menu': '2 51 40', // #023328 (dark surface)
  'rgb-surface-popover': '2 51 40', // #023328 (dark surface)
  'rgb-border-menu': '30 84 70', // #1E5446 (dark border-subtle)
  'rgb-surface-composer': '10 65 52', // #0A4134 (dark surface-muted, chat-composer)
  'rgb-surface-search': '2 51 40', // #023328 (dark surface)
  'rgb-surface-sidebar': '1 36 29', // #01241D (dark background)
  'rgb-surface-disabled': '10 65 52', // #0A4134 (dark surface-muted)
  'rgb-text-disabled': '169 195 187', // #A9C3BB (dark text-muted; disabled text stays readable)
  'rgb-border-disabled': '30 84 70', // #1E5446 (dark border-subtle)

  // Status colors
  'rgb-status-success': '169 216 74', // #A9D84A (dark success)
  'rgb-status-success-subtle': '25 56 22', // #193816 (derived: dark success container)
  'rgb-status-success-border': '76 120 40', // #4C7828 (derived: dark success at 40% over its container)
  'rgb-status-success-strong': '169 216 74', // #A9D84A (dark success)
  'rgb-status-info': '176 196 211', // #B0C4D3 (derived: slate lightened for the dark page)
  'rgb-status-info-subtle': '30 46 56', // #1E2E38 (derived: dark info container)
  'rgb-status-info-border': '66 85 99', // #425563 (slate)
  'rgb-status-info-strong': '176 196 211', // #B0C4D3 (derived: slate lightened for the dark page)
  'rgb-status-warning': '242 183 91', // #F2B75B (dark warning)
  'rgb-status-warning-subtle': '61 43 10', // #3D2B0A (derived: dark warning container)
  'rgb-status-warning-border': '138 83 0', // #8A5300 (warning)
  'rgb-status-warning-strong': '242 183 91', // #F2B75B (dark warning)
  'rgb-status-error': '255 138 122', // #FF8A7A (dark error)
  'rgb-status-error-subtle': '77 30 26', // #4D1E1A (derived: dark error container)
  'rgb-status-error-border': '143 28 19', // #8F1C13 (error-hover)
  'rgb-status-error-strong': '255 138 122', // #FF8A7A (dark error)
  'rgb-status-neutral': '213 227 223', // #D5E3DF (dark text-body)
  'rgb-status-neutral-subtle': '10 65 52', // #0A4134 (dark surface-muted)
  'rgb-status-neutral-border': '30 84 70', // #1E5446 (dark border-subtle)
  'rgb-status-verified': '197 232 108', // #C5E86C (lemon-green)
  'rgb-text-on-status': '3 70 56', // #034638 (dark on-action / forest-green)

  // Brand colors
  'rgb-brand-purple': '197 232 108', // #C5E86C (lemon-green; SNB has no purple)
  'rgb-avatar-fill': '132 189 0', // #84BD00 (dark chat-accent / lime-green)
  'rgb-avatar-text': '3 70 56', // #034638 (dark on-action)
  'rgb-avatar-placeholder': '10 65 52', // #0A4134 (dark surface-muted)
  'rgb-avatar-edge': '30 84 70', // #1E5446 (dark border-subtle)
  'rgb-illustration-subtle': '0 106 82', // #006A52 (dark-green)
  'rgb-illustration': '132 189 0', // #84BD00 (lime-green)
  'rgb-illustration-strong': '197 232 108', // #C5E86C (lemon-green)
  'rgb-scrollbar-thumb': '255 255 255', // #FFFFFF (the stock role, drawn at its alpha)
  'rgb-page-canvas': '1 36 29', // #01241D (dark background)
  'rgb-select-fill': '2 51 40', // #023328 (dark surface)
  'rgb-select-edge': '111 156 144', // #6F9C90 (dark border-strong)
  'rgb-button-neutral-border': '30 84 70', // #1E5446 (dark border-subtle, drawn opaque in dark)
  'rgb-button-neutral-text': '255 255 255', // #FFFFFF (dark text-heading, matching text-primary)
  'rgb-button-neutral-hover': '10 65 52', // #0A4134 (dark surface-muted, matching surface-hover)
  'rgb-link-inline': '197 232 108', // #C5E86C (dark link / lemon-green)
  'rgb-toast-edge': '111 156 144', // #6F9C90 (dark border-strong)
  'rgb-stroke-ink': '255 255 255', // #FFFFFF (the stock role, drawn at its alpha)
  'rgb-file-document': '66 85 99', // #425563 (slate, the tile holds its own white ink)
  'rgb-file-sheet': '59 115 0', // #3B7300 (success)
  'rgb-file-code': '138 83 0', // #8A5300 (warning)
  'rgb-file-artifact': '0 106 82', // #006A52 (dark-green, apart from the dark page)
  'rgb-file-audio': '0 106 82', // #006A52 (dark-green)
  'rgb-file-video': '166 64 52', // #A64034 (derived: peach deepened to hold the white ink)
  'rgb-file-generic': '86 101 110', // #56656E (text-muted)
  'rgb-file-ink': '255 255 255', // #FFFFFF (on-action)

  // Code syntax
  'rgb-syntax-text': '255 255 255', // #FFFFFF (dark text-heading)
  'rgb-syntax-comment': '169 195 187', // #A9C3BB (dark text-muted)
  'rgb-syntax-meta': '176 196 211', // #B0C4D3 (derived: slate lightened for the dark page)
  'rgb-syntax-builtin': '242 183 91', // #F2B75B (dark warning)
  'rgb-syntax-keyword': '132 189 0', // #84BD00 (lime-green)
  'rgb-syntax-string': '197 232 108', // #C5E86C (lemon-green)
  'rgb-syntax-attr': '255 138 122', // #FF8A7A (dark error, the peach family)
  'rgb-syntax-title': '111 211 181', // #6FD3B5 (derived: dark-green lightened for the dark page)

  // Series
  'rgb-series-1': '132 189 0', // #84BD00 (lime-green)
  'rgb-series-2': '197 232 108', // #C5E86C (lemon-green)
  'rgb-series-3': '143 169 184', // #8FA9B8 (derived: slate lightened for the dark page)
  'rgb-series-4': '223 119 107', // #DF776B (peach)
  'rgb-series-5': '111 211 181', // #6FD3B5 (derived: dark-green lightened for the dark page)
  'rgb-series-6': '201 220 214', // #C9DCD6 (text-on-inverse-muted)
  'rgb-series-7': '111 156 144', // #6F9C90 (dark border-strong)
  'rgb-series-8': '169 195 187', // #A9C3BB (dark text-muted)
  'rgb-category-icon-1': '213 227 223', // #D5E3DF (dark text-body, follows text-secondary)
  'rgb-category-icon-2': '213 227 223', // #D5E3DF (dark text-body, follows text-secondary)
  'rgb-category-icon-4': '213 227 223', // #D5E3DF (dark text-body, follows text-secondary)
  'rgb-category-icon-5': '213 227 223', // #D5E3DF (dark text-body, follows text-secondary)
  'rgb-category-icon-6': '213 227 223', // #D5E3DF (dark text-body, follows text-secondary)
  'rgb-category-icon-7': '213 227 223', // #D5E3DF (dark text-body, follows text-secondary)

  // Switch
  /** Dark enough to hold 3:1 against both the white thumb and the Lime checked fill. */
  'rgb-switch-unchecked': '42 98 83', // #2A6253 (derived: between dark border-subtle and dark-green)
  'rgb-switch-thumb': '255 255 255', // #FFFFFF (surface)
  'rgb-checkbox-fill': '2 51 40', // #023328 (dark surface)

  // Table
  'rgb-table-header-text': '255 255 255', // #FFFFFF (dark text-heading)
  'rgb-table-header-fill': '10 65 52', // #0A4134 (dark surface-muted, table headers)

  // Presentation
  'rgb-presentation': '2 51 40', // #023328 (dark surface)
};

/**
 * SNB's shape, from DESIGN.md "Shapes": small radii so the logo's Arch stays distinctive.
 * Controls (buttons, inputs, tooltips, tabs) take `sm`, surfaces (cards, dialogs, menus,
 * popovers) take `md`, checkboxes `xs`, and chips and avatars keep `full`.
 */
const snbAppearance: Partial<IThemeAppearance> = {
  controlRadius: '0.25rem', // rounded.sm
  surfaceRadius: '0.5rem', // rounded.md
  largeSurfaceRadius: '0.5rem', // rounded.md, dialogs
  menuRadius: '0.5rem', // rounded.md, listboxes
  popoverRadius: '0.5rem', // rounded.md
  menuPanelRadius: '0.5rem', // rounded.md
  compactPanelRadius: '0.5rem', // rounded.md
  composerActionRadius: '0.25rem', // rounded.sm, the chat-send-button
  tooltipRadius: '0.25rem', // rounded.sm
  tabRadius: '0.25rem', // rounded.sm
  authControlRadius: '0.25rem', // rounded.sm
  checkboxRadius: '0.125rem', // rounded.xs
  radiusSm: '0.125rem', // rounded.xs
  radiusMd: '0.25rem', // rounded.sm
  radiusLg: '0.25rem', // rounded.sm
  radiusXl: '0.5rem', // rounded.md
  radius2xl: '0.5rem', // rounded.md
  radius3xl: '0.75rem', // rounded.lg
  /** Neo Sans is SNB's licensed typeface and is not self-hosted: a browser that has it renders
   *  in it, every other one falls through to the stock Inter stack. */
  fontFamily: "'Neo Sans', Inter, 'Inter Fallback', sans-serif",
  displayFontFamily: "'Neo Sans', Inter, 'Inter Fallback', sans-serif",
};

export const snbTheme: ThemeDefinition = Object.freeze({
  version: 1,
  name: 'snb',
  modes: {
    light: { colors: snbLightTheme, appearance: snbAppearance },
    dark: { colors: snbDarkTheme, appearance: snbAppearance },
  },
});
