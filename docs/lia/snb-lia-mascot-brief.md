# SNB welcome mascot — designer brief

**Client:** Saudi National Bank (SNB), Kingdom of Saudi Arabia
**Product:** The bank’s AI chat welcome screen (LibreChat)
**Ask:** Redesign **Lia**, the pixel mascot that stands on the composer, so he feels like SNB — calm, trustworthy, and Saudi — while still working in the existing animation engine.
**Audience for this file:** Graphic designer / pixel artist. Engineering will rebuild the approved art as code. Do not deliver only a smooth illustration.

Confirm every brand color, the Arch symbol, and the wordmark with SNB Brand / Corporate Communications before final art. Public color lists disagree with each other. This brief does not replace the official brand book.

---

## 1. What you are redesigning

Lia is a small **pixel character drawn live on a canvas**. He is not an image file in the app today. He stands on the welcome-screen message box, waves, walks a few steps, looks at the cursor, and shows a short speech bubble. He is decorative. He is off until a person turns him on in Settings.

He reads today as a **teal retro monitor** with a cream face on the screen and a small feather on top. That look is LibreChat’s, not SNB’s. Keep the idea (a small companion on the welcome screen). Replace the identity.

**The look:** he stays a robot. A red-and-white **شماغ** and a black **عقال** sit on his head, the face is a black screen with a mint smile, the body is white, and one hand waves. See "The robot in a shemagh" below. There is no human, and no thobe.

---

## 2. How he has to be built

Design on this grid. If the art does not fit it, engineering cannot use it without a rewrite.

| Rule | Value |
|---|---|
| Canvas | **64 × 58 pixels**, transparent background |
| On screen | Drawn at **2×** (128 × 116 CSS pixels), crisp pixels, no blur |
| Also preview | Show the same frame at **1×** (actual pixels) and **4×** (for review) |
| Body | Monitor top-left sits at pixel **(12, 20)**. Feet stand on row **57** |
| Screen (the face) | **32 × 21 pixels**, inset from the bezel |
| Arms | **1-pixel lines** plus a **2 × 2** hand. They reach into the empty margin around the body (raised hands, waves) |
| Feet | Two feet, each about **4 × 2** pixels |
| Palette | **About 10–14 flat colors.** No gradients, no anti-aliasing, no glow blurs |
| Outline | 1 pixel, darker than the body, so he reads on **white and near-black** |
| Themes | His colors do **not** change with light/dark mode. He must work on both |
| Language | The page is Arabic (right to left) and English. He must not lean to one side. No words baked into the sprite |

The face is a separate layer from the body. Eyes, mouth, and small extras (a thoughtful brow, a blink) swap on the **same** 32 × 21 screen. Design the face so those swaps still look like one character.

Pixel rule: every shape is whole pixels. A circle is a chunky oval. A line is a staircase. That is the style, not a limitation to smooth away.

---

## 3. Recommended direction for SNB

**One sentence:** a small white robot in a red-and-white shemagh and a black agal, with a black screen for a face and one hand raised in a wave.

### Personality

He is a **quiet colleague**, not a desktop pet.

- Warm, precise, patient
- Greets, thinks, types along, and waits
- Never jokes about money, balances, errors, or the bank “crashing”
- Speaks Arabic first. English is the second line, not the only line

**Name.** Do not call him الأهلي or SNB. That is the bank, not a character.

Offer the brand team one name, in Arabic and Latin:

| Name | Arabic | Why it fits | Watch-out |
|---|---|---|---|
| **Bayan** (preferred) | بيان | Clarity, a clear statement. Short in both scripts | Confirm it is free to use internally |

Avoid **Sanad / سند** (already a Saudi government service) and **Raseed / رصيد** (too on-the-nose for a bank).

### Color

Match the reference sticker. These are costume colors, not the SNB logo palette.

| Role | Hex | Where |
|---|---|---|
| Outline | `#1A1A1A` | 1 pixel around every shape |
| Body | `#F7F4EE` | Torso and arm |
| Screen | `#14161C` | The face |
| Bezel | `#F7F4EE` | The frame around the screen |
| Smile and eyes | `#5EE0A0` | Happy eyes and the smile. Blink and concerned swap the shape, not the color |
| Shemagh red | `#E23B3B` | The red squares of the check |
| Shemagh white | `#FFFFFF` | The white squares |
| Agal | `#1A1A1A` | The two cords |
| Glove | `#6C4DFF` | The waving hand. Brand may switch this one color to SNB green |

**Do not redraw the SNB Arch or the wordmark inside the sprite.** At this size the mark will be wrong, and the brand rules say the master artwork is never redrawn.

### Shape

- A **شماغ** covers the top of the head and hangs down both sides of the screen. The screen stays clear.
- A double **عقال** sits on the shemagh, above the screen.
- The body is a white rounded shape under the screen, with a small base so he can stand on the composer.
- One hand is raised in a wave. The other arm stays down.
- No feather, no human face, no thobe.
- No cash, coins, riyal notes, bank cards with fake numbers, or locks as props.
- No Saudi flag, palm-and-swords, national emblem, or calligraphy of the Shahada.

### Face

The face is the product. At 32 × 21 pixels, design these **as separate frames on the same head**:

1. **Idle** — calm, slight smile, eyes open. This is the default. It must feel trustworthy in one glance.
2. **Blink** — eyes as a 1-pixel line. Used constantly, so it must match the idle eyes.
3. **Listening / curious** — eyes a little wider, small raise. Shown when the person focuses the composer.
4. **Thinking** — flat or small mouth, eyes to one side. For “working”, not for “confused”.
5. **Pleased** — a wider smile. For hello and thank-you. No hearts, no blush spam.
6. **Focused** — level eyes, small mouth. For typing and long messages.
7. **Concerned** — lowered brows, flat mouth. For a problem. Not crying, not dizzy, not X eyes, not a blue “crash” screen.

Skip for this bank version: heart eyes, dollar eyes, sunglasses-as-a-joke, tears, spirals, kisses, drool, mustache, monocle. They fight the brand.

Eyes should sit in the **upper half** of the screen with a clear gap between them, so he still reads at 128 pixels wide on a laptop and on a phone.

### Motion (design the poses, engineering will animate)

Provide stills for:

- Arms at rest
- Right-hand wave (and the same wave on the left, for balance)
- Both hands over the keyboard, as if typing
- A small nod (body 1–2 pixels lower)
- Standing, and one walking step (one foot up by 1 pixel)

He can still walk a short distance along the composer. Keep walks slow. Do not design dances, moonwalks, cartwheels, or a “beep boop” robot routine as the SNB set. Those can stay out of the bank build.

Speech bubble (engineering styles this; you only set tone):

- Short Arabic lines, then English
- Examples to write, not to draw into the pixel art: «أهلاً», «حاضر», «أفكر», «تمام»
- No «oops», no jokes, no hearts, no «gg»

### Light and dark pages

Check every frame on:

- White `#FFFFFF`
- Warm off-white `#F7F6F2`
- SNB dark green (the page may be dark)
- Near-black `#121212`

The outline and the screen must still separate him from the page. If he vanishes on dark green, the outline is too close to the body.

### Arabic layout

The greeting can sit on either side of him, and Arabic pages are right to left. Design him **front-facing and centered**. Do not put a badge, name, or prop on only one side.

---

## The robot in a shemagh

This is the look to draw. The reference is a rounded robot sticker: white body, black screen face, red-and-white **شماغ** over the head, black **عقال** on the cloth, one hand up in a wave. He is not a person. No thobe, no beard, no ghutra-on-a-man.

| Piece | What to draw |
|---|---|
| **Screen** | A rounded black square with a pale bezel. Happy eyes and a wide smile in mint green (`#5EE0A0`). The same screen swaps to blink, thinking, and concerned. |
| **شماغ** | Red and white small checks, draped over the top and down both sides of the screen. Saudi red-and-white, not a black-and-white keffiyeh. |
| **عقال** | Two black cords across the top of the shemagh, with cloth showing between them. |
| **Body** | White and rounded, under the screen. |
| **Wave** | One arm up, ending in a solid glove. The reference glove is violet (`#6C4DFF`). Brand may recolor that glove to SNB green. Everything else stays. |

Draw him on the same **64 × 58** grid, with a 1-pixel outline, and check him on white and on dark green. The green terminal recolor earlier in this brief is retired. Follow this silhouette.

The earlier green-shell pictures in the Figma spec are retired too. Use the robot study instead.

---

## 4. What to deliver

1. **Palette sheet** — role name, hex, where it is used. Mark which values Brand has confirmed.
2. **Pixel grid** — 64 × 58, idle pose, transparent PNG at 1× plus a 4× preview on white and on dark green.
3. **Face sheet** — the seven faces in section 3, each on the 32 × 21 screen, same bezel.
4. **Pose sheet** — rest, wave, type, nod, one walk step.
5. **Source file** — Aseprite (`.aseprite`) or a Figma file with the pixel grid snapped to a 1px grid. Layers: outline, body, screen, face, accent.
6. **Don’t sheet** — three small examples of misuse (logo crammed in the screen, smooth vector, money prop).
7. **Name options** — Bayan, or your alternative, in Arabic and Latin, one line on why.

File names: `snb-mascot-idle.png`, `snb-mascot-faces.png`, `snb-mascot-poses.png`, `snb-mascot-palette.pdf`.

---

## 5. Acceptance checklist

- [ ] Reads as SNB green at a glance, at 128 × 116 pixels, without the logo being redrawn
- [ ] Readable on white and on dark green
- [ ] Face works for all seven expressions without moving the screen
- [ ] Arms and feet stay inside the 64 × 58 canvas, including a raised wave
- [ ] Flat pixels only. No anti-aliasing, gradients, or blur
- [ ] No flag, national emblem, currency, fake card numbers, or romantic symbols
- [ ] No words inside the sprite
- [ ] Gold appears once
- [ ] Brand has confirmed the greens and gold before the files are called final

---

## 6. Reference — how Lia is built today

For engineering, after you approve a direction. The designer does not need to edit these files.

| Piece | File |
|---|---|
| Colors | `client/src/components/Lia/engine/pixels.ts` (`C`) |
| Body, arms, feet | `client/src/components/Lia/engine/body.ts` |
| Face | `client/src/components/Lia/engine/face.ts` |
| On-screen size (2×) | `client/src/components/Lia/Stage.tsx` (`SCALE`) |
| Show / hide | Settings → `showLia`. Deployment switch: `interface.mascot` in `librechat.yaml` |

Current palette, so you can see the roles you are replacing:

| Token | Hex | Role |
|---|---|---|
| `O` | `#0F2A33` | Outline |
| `BODY` | `#3B9EA3` | Shell |
| `HI` | `#74D0CF` | Top / left light |
| `LO` | `#2A7378` | Bottom / right shadow |
| `SCREEN` | `#1F4F7C` | Display |
| `DEEP` | `#173D61` | Display shadow |
| `GLOW` | `#8FCBE8` | Screen edge |
| `BLOB` | `#F3F6E4` | Face |
| `EYE` | `#0B1218` | Eyes and mouth |
| `LED` | `#F2A33A` | Status light |
| `FEATHER` | `#6CC4F0` | Head feather (remove) |

---

## 7. Out of scope

- A new illustration style (vector, 3D, or a large hero character)
- App screens, the chat layout, or the SNB logo lockup
- A new animation engine
- Marketing posters, except a single 4× preview so stakeholders can see him at a readable size
