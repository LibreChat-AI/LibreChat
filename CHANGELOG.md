# Changelog

All notable changes to this fork are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the fork is versioned with
[Semantic Versioning](https://semver.org/) (current version in `VERSION`). Upstream
LibreChat versions are tracked separately in `package.json`.

## [Unreleased]

## [0.40.44] - 2026-12-14
### Removed
- **Local coding model** (`hivegpt-coder`, Qwen2.5-Coder 32B): the `LocalCoder` endpoint, the
  `local-coder` spec, `LOCAL_MODEL_CODER*` in compose and `.env.coolify.example`, and its row in
  `BILLING.md`. It was too slow on CPU. The Ollama container no longer pulls it. Remove the old
  download from the volume with `ollama rm hivegpt-coder huihui_ai/qwen2.5-coder-abliterate:32b`
  (about 20 GB), and unset `LOCAL_MODEL_CODER*` in Coolify.

## [0.40.43] - 2026-12-14

### Added
- **Stock sources** `pexels`, `unsplash`, `pixabay` and `openverse` (CC0 and public domain only,
  which includes Wikimedia Commons), each behind `clipTools.stockSources.*` and its env key
  (`UNSPLASH_ACCESS_KEY`, `PIXABAY_API_KEY`, `PEXELS_API_KEY`; added empty to `docker-compose.yml`
  and `.env.coolify.example`). Stock refs take an optional `provider`; scenes with the same query
  get successive results instead of the first one. Unsplash follows its API guidelines
  (attribution links with utm, download-tracking call).
- **Review fixes**: a music length read failure in the Remotion worker now plays one copy of the
  track instead of cancelling the render; project part drafts use the project's tone; rendering a
  project part that is already rendering answers `busy` before anything is held; stock downloads
  refuse redirects and pictures over 15 MB. The unenforced `targetLufs` claim was removed from the
  music manifest (loudness of the synthesised tracks is not measured in this build).
- **Picture credits** are stored per job (`credits`) and listed under the finished clip on the job
  card; they are not drawn on the video (Pexels keeps its on-screen credit).
- **Icons** from Lucide (`lucide:name`) and Phosphor (`ph:name`) next to Tabler; unprefixed names
  that Tabler lacks are looked up there before falling back to the sparkle.
- **Themes** `ocean` and `sand`, and a per-scene `backdrop` texture (`mesh`, `grid`, `paper`,
  `neon`, `waves`, `dots`).
- `deploy/remotion/assets/manifest.json` and `test/assets.test.mjs`: every bundled file needs a
  source URL and an allowed licence. Terms of the sources are tabulated in `docs/saas/clip-wizard-fa.md`.

### Not done
- Open Peeps and Lottie files are not bundled (licence and review reasons in
  `deploy/remotion/LICENSES.md`). GIPHY and Tenor are excluded. Nothing was rendered or seen.

## [0.40.42] - 2026-12-13

### Added
- **Music pipeline limited to CC0 / public domain**: `deploy/remotion/music/manifest.json` (licence,
  author, source URL, sha256, category, loop point, fade) and `scripts/fetch-music.mjs`, which runs
  at Docker build time, verifies sha256, normalises to -16 LUFS and fades the tail out.
  `test/music.test.mjs` rejects any entry whose licence is not CC0/PD. No third party track is
  bundled yet: none was fetched or heard; `music/candidates.json` lists where to look. The eight
  synthesised tracks stay as the fallback.
- **Music volume** slider in the clip wizard (`settings.musicVolume`, saved with the project) and
  a configurable ducking depth (`settings.musicDuck` / storyboard `music.duck`, 0 to 1). The
  default stays 0.72.
- The wizard shows a **ducking depth** slider next to the music volume (saved with the project as
  `settings.musicDuck`) and the **category** of each track, from the manifest, in the track picker
  (`musicCategories` in the wizard config). The `create_remotion_clip` tool accepts `music_duck`,
  and `skill/clip-builder/SKILL.md` documents the manifest, volume and ducking.

### Changed
- **Music loop handling** in the Studio: a clip no longer than its track plays it once and fades
  out at the end instead of looping; a longer clip repeats the track with a one second crossfade
  (`src/studio/musicLoop.mjs`, covered by `test/musicLoop.test.mjs`).

## [0.40.41] - 2026-12-12

### Added
- **Narration tone, separate from the voice** in the clip wizard: all eleven tones (documentary,
  news, explainer/educational, storytelling, motivational, advertising, calm, conversational,
  luxury, children, suspense) in `clipTools.tones`. Each has a Persian Gemini instruction, an
  ElevenLabs v4 tag, suggested voice ids and a speed factor. The tone reaches the Gemini
  `instructions` and the ElevenLabs tag, the AI draft prompt, the voice sample (`toneId`), the
  estimate and the render (`audio.tone`). A tone picker sits in Settings and beside the voice on
  the storyboard step. The duration helper reads the configured speeds (its `TONE_SPEED` table now
  comes from the defaults).
- The render step shows the estimated credits only when the estimate matches the storyboard, voice,
  tone and images; otherwise it says the estimate is out of date.
- `clipTools.wizard.projects.maxPerUser` (default 20) and `retentionDays` (default 30) replace the
  fixed project limits; the wizard config response carries them to the UI.

### Notes
- No tone has been heard and the ElevenLabs tags are unverified. The owner runs the listening tests
  on the server and tunes `clipTools.tones`.

## [0.40.40] - 2026-12-11

### Added
- **Saved multi-part clip projects in the wizard**: «پروژههای من» lists a user's projects with
  Continue and Delete. A project holds the topic or script, shared settings, a continuity summary
  and parts, each with its storyboard, status, job and file. At most 20 projects per user, kept 30
  days after the last save (TTL index on `expiresAt`, reads ignore expired rows).
- «Split this topic into N clips» (2 to 10): the model plans the parts, charged only after a usable
  plan and after the 20-project check. Part n is drafted with the same draft path, continuing from
  the summary of the parts before it, at no extra model cost.
- Autosave of settings and the open part's storyboard, made from a version; a project saved from
  elsewhere answers `version_conflict` and nothing is overwritten. `?project=&part=` in the address.
- Endpoints under `/api/clip/wizard/projects` (list, create, series, read, save, part draft,
  delete). Another user's project answers 404. Render accepts `project: { id, part }` and the part's
  status follows its `MediaJob`.
- Data-schemas `ClipProject` model (tenant isolation) and methods; new error codes `not_found`,
  `project_limit`, `version_conflict`.

## [0.40.39] - 2026-12-10

### Added
- **Automatic clip length in the wizard**: «مدت کلیپ» defaults to automatic. The draft prompt no
  longer says "about N seconds"; the model picks the length from the topic's depth, and the user
  can still set a number. A scene lasts the longer of its type minimum and its narration time plus
  0.6 s (Persian about 2.2 words/s times a tone speed factor), from one shared helper
  (`packages/api/src/clip/wizard/duration.ts`) also used by the estimate. Settings show the
  estimated length once a storyboard exists.
- Config lever `clipTools.wizard.duration.auto` (default `true`); `false` keeps the old 30 s target.
- **Behaviour change**: automatic length is the owner's deliberate default, so a draft without a
  user length no longer aims for 30 s and may produce longer (costlier) clips. The estimate step
  still shows the cost before any paid render.
- `POST /api/clip/wizard/estimate` returns an optional `narrationSec`.

## [0.40.38] - 2026-12-09

### Changed
- **Clearer AI controls in the clip wizard**: one labelled «ask AI» button for the whole clip and
  one per scene. The scene box has a «what to change» selector (scene, narration, on-screen text,
  scene type) and quick presets; narration keeps one small rewrite icon, and move up/down/delete
  sit behind a «...» menu.
- **Scene pictures**: the description starts empty and nothing is written or spent unasked. One
  «generate image» button covers SVG and AI pictures; there is no «SVG for all scenes» button. The
  AI picture cost shown is that of the selected image model. Source and description persist
  across step switches.

### Added
- `POST /api/clip/wizard/scene-prompt`: writes a picture description from the previous, current
  and next scene, only on request, charged at the model's token rates after a usable answer.

### Fixed
- `config/librechat.saas.yaml` voices: ElevenLabs moved from `eleven-v3` to `eleven-v4` and Gemini
  from `pcm` to `wav`; a new test checks every voice against the TTS registry. Not heard.

## [0.40.37] - 2026-12-08

### Added
- **Five more background tracks and previewable samples in the clip wizard**: `lofi`, `uplift`,
  `suspense`, `playful` and `warm` join `ambient`, `pulse` and `cinematic`. All eight are
  synthesised by `deploy/remotion/scripts/music.mjs` (original, CC0 1.0, no third-party audio;
  licenses listed in `deploy/remotion/LICENSES.md` and `public/music/LICENSE.md`). The Remotion
  worker image grows by about 1.4 MB. The wizard settings step has a «Background music» section
  (as drafted, none, or a track) with a play button per track; 15 s mono 64 kbps samples
  (about 0.94 MB in total) are static files in `client/public/assets/clip-music/`.
  `GET /wizard/config` lists `music` and `settings.music` on render overrides the storyboard.
  Persian docs end with a short list of recommendations for the owner. Nothing was listened to;
  the tracks have not been heard.

## [0.40.36] - 2026-12-07

### Added
- **Manual scene markers for the clip wizard's own voice**: after uploading or recording audio, the
  user plays it and taps where each new scene starts. `settings.ownVoice.markers` (scenes minus one
  times, seconds) is validated on the server (count, order, 1 to 30 s per scene) and sets the scene
  lengths; without marks the lengths still follow the text share. New `wizard.ownVoice.sttAlign`
  flag (off by default) is a placeholder: no transcription API with word timestamps could be
  verified, so it changes nothing. Persian docs explain how to attach your own voice and how
  accurate the sync is.

## [0.40.35] - 2026-12-06

### Added
- **Persian TTS through OpenRouter for clip narration**: four models, `google/gemini-3.8-flash-tts`,
  `google/gemini-3.8-flash-lite-tts`, `elevenlabs/eleven-v4` and `elevenlabs/eleven-v4-turbo`, with
  one adapter per family (`packages/api/src/clip/tts`). A `clipTools.voices` entry can now set
  `personaId`, `stylePreset`, `textMode` (`original` or `optimized`) and `format: wav`. Gemini gets
  `instructions` and WAV (mp3 is made on the server with ffmpeg); ElevenLabs gets a string with an
  English audio tag and no `instructions`. A combination the model does not support is refused with
  a message, never changed. The wizard shows the optimized text (numbers, times, dates, ticket
  numbers, ZWNJ, VMware) before it is spoken (`POST /api/clip/wizard/tts-text`). Errors 400 to 403
  are not retried, 429 and 502 are retried a few times, `X-Generation-Id` is logged, and no spoken
  text is logged. Voices configured before this keep their old request. Not tested with a real key
  or by ear: see `docs/saas/clip-wizard-fa.md`.

## [0.40.34] - 2026-12-05

### Added
- **Environment reference for the clip and time-pack work since 0.40.15**: the Persian guide
  `docs/saas/ENV_REFERENCE_FA.md` lists every environment variable and `clipTools`,
  `mediaGeneration` and `timePack` key with its default, whether it is required, and the
  `file:line` that reads it. Only `OPENROUTER_KEY` is required; `PEXELS_API_KEY`, the Higgsfield
  keys, `CLAUDE_TIME_*` and the Remotion limits are optional. Linked from
  `docs/saas/DEPLOY_COOLIFY.md`.

### Changed
- `.env.coolify.example` now shows `REMOTION_MAX_CONCURRENT=2`, matching the compose default
  (the old example said 1, which silently kept one render at a time when copied into Coolify),
  and lists `REMOTION_JOB_TIMEOUT_MAX_MS`, the Higgsfield variables and the clip wizard
  rate-limit variables. `.env.example` comments point to the reference. No code behavior change.

## [0.40.33] - 2026-12-04

### Fixed
- **Clip wizard samples and pictures were invisible**: voice samples, style samples, AI image
  models, scene SVGs, own-picture upload and own voice were not visible. Causes: the owner levers `wizard.images.enabled`,
  `wizard.images.modelSamples`, `wizard.sceneImages.{svg,upload}` and `wizard.ownVoice.enabled`
  were all `false` in `config/librechat.saas.yaml`, and the page showed nothing and said nothing;
  the config query was refreshed only every 60 s, so a sample made after the page opened did not
  appear; after a failed background pass (bad token, worker down) the next pass waited up to 10
  minutes.
- **Sample retries**: background voice and style sample passes now retry after the short back-off (60 s) when one
  failed, instead of the full 10 minute interval.

### Added
- Config response `availability` (`images: off | no_models | on`, `modelSamples`,
  `paidVoicesHidden`); the wizard shows why AI pictures, image-model samples, paid voices, scene
  pictures or own voice are missing.
- The config query polls every 20 s while an image-model sample is pending.
- en and fa strings `com_clipwizard_images_off`, `_images_no_models`, `_style_sample_off`,
  `_voices_hidden`, `_ownvoice_off`, `_scene_images_off`.

### Changed
- `config/librechat.saas.yaml` turns on `wizard.images.enabled`, `images.modelSamples`,
  `sceneImages.svg`, `sceneImages.upload` and `ownVoice.enabled`. Schema defaults stay off. See
  `docs/saas/clip-wizard-fa.md` for what the owner must switch on.

## [0.40.32] - 2026-12-03

### Fixed
- **Clip wizard Back no longer breaks the wizard**. Causes: the step lived only in a Jotai atom, so
  browser Back left `/clip` for the previous page; the draft result was handled by per-call
  `mutate` callbacks that react-query drops when the step unmounts, so a draft finished after
  Back was lost (and charged); the «too long» split offer lived in `Topic` local state; the
  topic step's Next led to an empty storyboard step.
- **«Write storyboard with AI» no longer skips the settings**. Before: the topic step drafted at once
  with the default 9:16 and 30 s and no voice or style check. Now the first click opens the
  settings step (aspect ratio, length, voice, style, image source) and the draft button there
  writes with them. After drafting the settings stay editable, with a warned «write again».

### Added
- One browser history entry per step (`?step=`); Back and Forward move between steps and keep the
  data. A step that cannot be shown (render without a checked storyboard) falls back to the
  nearest one that can.
- Draft state in atoms (`clipWizardDraftingAtom`, `clipWizardDraftFailureAtom`,
  `clipWizardSettingsConfirmedAtom`); `useDraftClipWizardMutation` takes hook-level callbacks.
- New en and fa strings `com_clipwizard_draft_settings_first`, `_settings_before_draft`,
  `_settings_rewrite_hint`, `_draft_again`.

## [0.40.31] - 2026-12-02

### Fixed
- A pasted ~3500 character script no longer ends up as a ~30 s clip without a word of warning.
  Causes: the topic tab is the default and treats text as a subject (target length 30 s); topics
  over `maxChatChars` (2000) were refused as a generic `invalid_request`; in «my text» mode the
  limit was `maxDurationSec` 90 (hard cap 180) so a 3 to 4 minute script (about 260 s spoken)
  needed splitting; the 75% word check let up to a quarter of the script drop unseen; the model
  output ceiling (6000 tokens) is small for long Persian scripts.
- A long text in the topic tab is never cut or summarised silently: new safe code
  `topic_too_long` (422) and an inline offer to use it as «my text».
- A script draft reports `script: { keptPercent, estimatedSec, part? }`; the storyboard step shows
  it when under 100% of the words came back or only one part was drafted.

### Added
- Longer clips: hard cap 180 to 300 s (server schema and render worker). Default `maxDurationSec`
  stays 90 in the schema; `config/librechat.saas.yaml` now sets 240, `maxScenes` 30,
  `renderTimeoutSec` 1200, `queueTimeoutSec` 1800. **Not timed on a real worker**; lower
  `maxDurationSec` if renders time out. No chunked rendering was added.
- `clipTools.renderSecPerClipSec` (default 2) and `render: { durationSec, estimatedSec,
  timeoutSec, fits }` on `POST estimate`, shown as an estimate with a warning when it is over
  `renderTimeoutSec`.
- `clipTools.wizard.llm.scriptMaxOutputTokens` (default 16000): output budget for a script draft,
  scaled to the script length and never below `maxOutputTokens`.

## [0.40.30] - 2026-11-30

### Added
- «My own voice» in the clip wizard voice step: upload an audio file or record in the browser,
  hear it, and use it instead of a synthetic voice. No speech call is made and no narration is
  charged (the estimate shows zero narration). New endpoint `POST /wizard/voice-upload` and
  `settings.ownVoice: { fileId }` on render and estimate.
- `packages/api/src/clip/audioProbe.ts`: types audio by its magic bytes (mp3, wav, ogg, webm, m4a)
  and reads the real length from the file (recordings without a declared length included). The
  render re-reads the owner's file, so a client-sent length is never trusted; another user's file
  is refused. New error code `invalid_audio` with English and Persian copy.
- Scene lengths follow the audio: its length is shared among the scenes by narration characters
  (1 to 30 s each, summing to the audio length). The render worker spreads each scene's words over
  that scene for captions with the user's audio. **Word timing is approximate**; the UI says so.
- Config `clipTools.wizard.ownVoice` (`enabled` default off, `maxUploadMb` up to 2, `maxSeconds`
  default 90, never above `maxDurationSec`).

### Fixed
- Scene uploads declare their size in the header (png, jpeg, webp); more than 8192 px a side or
  33 million pixels, or an unreadable header, is refused as `invalid_image`.
- Own-voice audio is saved with the speech context (as narration audio is), not `image_generation`.
  It is still removed by the normal file retention; no separate delete after render.
- The render worker checks event and link attributes inside tags only, so SVG text such as
  "one = 1" is no longer refused.
- SVG `d` and `points` attributes may be up to 50,000 characters (the document byte cap still
  applies); other attributes keep the 4,000 cap.
- The model sample writer logs safe error metadata instead of provider error text.

### Not included
- Marking scene breaks by hand, and a separate delete of the audio after render (it is removed by
  the normal file retention).

## [0.40.29] - 2026-11-30

### Added
- Scene pictures in the clip wizard storyboard. Image, split and logo scenes get a «picture»
  control: SVG drawn by the wizard model, an AI picture (set here, made at render and priced in the
  storyboard estimate as before), or the user's own png, jpeg or webp. New endpoints
  `POST /wizard/scene-svg` and `POST /wizard/scene-upload`; new storyboard image source
  `{ "source": "svg", "svg": "..." }`.
- `packages/api/src/clip/svg.ts`: an allowlist SVG sanitizer that rebuilds the document from a strict
  tokenizer (no script, foreignObject, use, image, event attributes, href or external/data URLs;
  SMIL and CSS animation only from an allowlist; size, element and depth caps), tested with hostile
  fixtures. The render worker shows SVG as an image file, never inline HTML, re-checks SVG assets,
  and serves `/media` with `nosniff` and a locked-down CSP.
- Uploads are typed by their magic bytes (the claimed name and mime are ignored), capped by
  `clipTools.wizard.sceneImages.maxUploadMb`, and saved as the signed-in user's own file.
- Config `clipTools.wizard.sceneImages` (`svg`, `maxSvgKb`, `upload`, `maxUploadMb`). Both
  features default to off.
- Error code `invalid_image` with English and Persian copy.

### Not included
- Whole-story «make pictures for every scene» in one click; each scene is set on its own.

## [0.40.28] - 2026-11-30

### Added
- Sample pictures of the AI image models, which the style section displayed but nothing produced.
  A new `ClipModelSample` collection (data-schemas model and methods) holds one picture per image
  model, or its failure count and next allowed try. A background pass started by `GET
  /wizard/config` (at most every 10 minutes, one model at a time) makes one picture per OpenRouter
  image model through the image service's new `sample` path: no access check, no hold, no ledger
  row, so no user is ever charged. A failure is recorded (safe code only, never provider text) and
  retried with a back-off of 10 minutes doubling per failure up to 6 hours. Higgsfield models get no
  sample.
- `clipTools.wizard.images.modelSamples` (default `false`) turns the pass on; nothing is generated
  until the owner opts in, which matches the previous behaviour.
- The config response marks a model `samplePending` when samples are on and none is stored yet;
  the wizard shows «نمونه هنوز آماده نیست» for it.

### Changed
- `POST /wizard/style-sample` with `kind: image` reads `ClipModelSample` instead of the voice
  sample collection (`image|<id>` keys were never written). It still never generates on a request.

### Tested
- Stubbed provider only: no provider keys were available, so no real image was generated or seen.

## [0.40.27] - 2026-11-30

### Added
- Per-element AI edit in the storyboard step: an «AI» button on the whole clip, each scene, its
  type, its on-screen text and its narration opens a small prompt box. New `POST
  /api/clip/wizard/edit` takes `target` (`narration`, `onScreenText`, `sceneType`, `scene` with a
  0-based `scene`, or `storyboard`) and `instruction`, and returns `{ storyboard, reply, credits }`.
  The server applies the model's answer to the target only (`applyScopedEdit`): other scenes and
  top-level fields come back byte-identical whatever the model sends. Credits are held, charged
  once after a usable answer and released otherwise, like the chat edit.
- One undo for the last AI change (Jotai `clipWizardAiUndoAtom`), available until the user edits by
  hand. An answer that arrives after a manual edit is dropped with a notice.

### Removed
- The generic «ask the model to change the clip» chat panel under every step (`Chat.tsx`, chat
  keys, `clipWizardChatAtom`). `POST /wizard/chat` stays for older clients.

## [0.40.26] - 2026-11-30

### Added
- Paste-your-own-script mode on `/clip`: a «متن من» tab next to the topic tab. The draft request
  takes `mode: 'script'`; the model keeps the user's wording, only fixes punctuation and splits
  the text into scenes with on-screen text, and the server checks that at least 75% of the
  script's words come back in the narration (one repair call, then `provider_failed`, no charge).
- `clipTools.wizard.llm.maxScriptChars` (default 12000) for scripts; topics keep `maxChatChars`
  (2000). `limits.maxScriptChars` is sent to the client.
- Safe code `script_too_long` (422) with `script: { estimatedSec, maxDurationSec, parts }` when the
  spoken length (word count / 2.2 per second for Persian, 2.5 for English) is above
  `clipTools.maxDurationSec`. The UI then offers the parts (each at most 85% of the limit, cut at
  paragraph or sentence ends, text unchanged) and a note that only the owner can raise the limit.
  `draft` takes `part` (1-based) to make one part.

### Notes
- `maxDurationSec` stays 90 in `config/librechat.saas.yaml` and the hard cap stays 180: a 3 to 4
  minute narration is about 260 s spoken, over even the cap, so parts are needed either way.

## [0.40.25] - 2026-11-30

### Changed
- Clips are no longer made in ordinary chats. The only way to make one is the `/clip` page,
  reached from the «کلیپ‌ساز» link in the sidebar (shown when `clipTools.wizard.enabled` is on).

### Removed
- The clip row of the composer «ساختن» row and the `+` menu (`useCreateEntries`, `Bar`), the
  clip flag handling in `featureToolFlags`, the staged-skill label for `clip-builder`, and the
  English strings `com_ui_create_clip*` and `com_ui_animation_styles`.
- Server side, `loadEphemeralAgent` no longer equips `create_remotion_clip` for
  `ephemeralAgent.clip` or a primed `clip-builder` skill, and skill preloading no longer adds it
  (`getChatClipTools` and `getSkillClipTools` are deleted). `ephemeralAgent.clip` stays in the
  type as deprecated and is ignored. The skill tool rejects `clip-builder` with a hint to use `/clip`.

### Kept
- The clip pipeline the wizard uses: `startClipJob`, the job runner, the `/api/clip` wizard
  endpoints, the tool registration in `ToolService` and `handleTools` (only loaded when a tool
  name is asked for by name), and `clipTools` configuration.
- Old chat messages with a `create_remotion_clip` tool call still render their progress or video
  card (`Part.tsx`, `MediaJob`, the tool label in `toolLabels.ts`).

### Not tested
- No browser, Docker or provider keys were available: the sidebar link and the composer menu were
  not looked at, and no clip was rendered.

## [0.40.24] - 2026-11-29

### Fixed
- The voice sample warm-up skips a voice inside its 60 second failure back-off, like the style
  warm-up, so a permanently failing paid voice is no longer re-called on every pass.
- Clip refund markers are written one after another, so a late write can no longer drop the
  other kind's marker and report a wrong amount owed.
- `POST /wizard/style-sample` has its own limiter (`CLIP_WIZARD_STYLE_WINDOW`, default 10
  minutes, and `CLIP_WIZARD_STYLE_MAX`, default 60), because a cold theme render holds the
  render worker's single preview slot that previews also use.

### Documented
- Samples of AI image models are not generated by any code yet: `hasSample` stays false for
  them and the wizard shows "none" until a writer for the `image|<id>` store key exists
  (see `docs/saas/clip-wizard-fa.md`). Built-in style samples are unaffected.

## [0.40.23] - 2026-11-29

### Fixed
- Client `tsc --noEmit` is clean again: `Payments/Checkout.tsx` no longer passes a possibly
  undefined `credits` to `formatPackUsd`, and the `CodeWorkspaceMenu` spec mocks
  `moveConversationCodeEnvironment` with its real response type.
- `ClipWizard/Steps.tsx` no longer uses a nested ternary (`no-nested-ternary`).
- The browser hand-off "other" label key is renamed `com_ui_browser_handoff_generic`, so the
  `_other` suffix no longer collides with the plural key check in `Translation.spec.ts`.

## [0.40.22] - 2026-11-29

### Added
- **Clip wizard preview step.** The `preview` step now shows one real key frame per scene,
  rendered by the Remotion worker's `renderStill` through the new `POST /api/clip/wizard/preview`.
  It follows `clipTools.preview`, `previewStills` and `previewTimeoutSec`, is free (AI and stock
  images appear as grey placeholders, nothing is narrated) and can be skipped. A busy worker
  slot answers `busy`, other worker failures `provider_failed`. The route has its own limiter
  (`CLIP_WIZARD_PREVIEW_MAX` per `CLIP_WIZARD_PREVIEW_WINDOW` minutes, default 20 per 10). The
  config response gains `preview`. The placeholder text is removed.
- **Sample pictures for the built-in styles ("سبکهای آماده").** The built-in styles section of the
  image settings and the style picker in the storyboard step show a real sample of every style.
  Each is rendered once with `renderStill` from a fixed sample scene through the new
  `POST /api/clip/wizard/style-sample`, stored in the `ClipVoiceSample` collection under
  `theme|<id>|v1` and served to everyone at no charge. Renders run one at a time, a failure is
  retried after 60 s, and a pass started by `GET /wizard/config` (at most every 10 minutes) makes
  the missing ones in the background.
- **AI image model samples only when one exists.** A model with a stored `image|<id>` sample is
  marked `hasSample` in the config and shows it; a sample is never generated on a request (the
  endpoint answers `no_sample`). Nothing writes these samples yet, so no model shows one until
  one is stored.

## [0.40.21] - 2026-11-29

### Changed
- **Clip wizard voice samples.** Every voice, free Edge voices included, now has a sample. Samples
  are made once at the platform's cost, stored in the new `ClipVoiceSample` collection (so they
  survive a restart) and served to everyone; no user is charged for a sample and
  `clipTools.wizard.sampleCharge` is deprecated and ignored (its default is now `platform`). Edge
  samples are spoken by the Remotion worker through the new `POST /tts-sample`. A background pass
  started by `GET /wizard/config` (at most every 10 minutes) makes the missing ones one at a time.
  A bad provider token only logs a warning and skips the voice; the voice is retried after 60 s
  and by the next pass. `hasSample` is true for all voices.
- **`clipTools.wizard.access` is `everyone`** in `config/librechat.saas.yaml`. Paid voices and AI
  images still check media access and credit where they charge.

### Fixed
- **Refund bookkeeping.** Each recorded refund (images, narration) is saved as `refundedCredits`
  right away. A retry after the final job write failed lists only the unrefunded remainder in
  `refundOwed`, so a manual settlement cannot pay the user twice.

### Notes
- Higgsfield has no speech or TTS endpoint in its public API documentation (only image and video
  models, with an audio reference as an input), so no Higgsfield voice was added. See
  `docs/saas/clip-wizard-fa.md`.

## [0.40.20] - 2026-11-29

### Fixed
- **Empty ClaudeTime replies.** With `balance.timePack.emptyRetry: true` a time-pack turn whose
  reply has no tool call and fewer than `emptyRetryMinChars` visible characters is run once more.
  The seat is released and taken again first (the shared request rate is charged again) and only
  the second attempt is metered. If no seat is free the first reply is kept. Default is off in the
  schema and on in `config/librechat.saas.yaml`.
- **Side calls on a time pack.** With `balance.timePack.sideModel` (`claude-haiku-5-5` in the SaaS
  config) the memory agent, summarization and title of a time-pack turn run on the pack's own
  endpoint, so the pack meters them and they no longer spend credit or fail with `token_balance`.
  A saved memory agent (`memory.agent.id`) keeps its configured model.
- **Wrong "activate the plan" error.** The late entitlement recovery in `BaseClient` refused a
  holder whose plan did not cover the endpoint with a bare `time_pack_required`, which showed the
  "activate the plan" copy. It now carries `reason` (`plan_mismatch` or `no_entitlement`) like the
  admission denial.

## [0.40.19] - 2026-11-29

### Added
- **Clip wizard, phase 2b (`/clip`).** The topic step writes a storyboard with a model the user
  picks (labels only, one model for all steps). Storyboard step: manual edits (narration, move,
  delete, voice, theme), a validator check, and a credit estimate before render. An in-wizard chat
  edits the storyboard without leaving the page. Settings gained image sources (built-in styles by
  default, AI images, Higgsfield) with a per-clip credit cap.
- **Endpoints** `POST /api/clip/wizard/draft`, `/chat` and `/estimate`; `GET config` now lists
  `models`, `defaultModelId`, `imageModels`, `imageCapCredits` and limits. New error codes
  `cap_exceeded` and `model_unavailable`.
- **LLM billing.** Model calls hold credit through `MediaBilling.hold`, charge once after a usable
  result at the chat token rates (`MediaBilling.record`, not `spendTokens`) and charge nothing on
  failure. The Claude time pack is never used. `draft` and `chat` share a limiter
  (`CLIP_WIZARD_LLM_WINDOW`, `CLIP_WIZARD_LLM_MAX`, default 20 per 10 minutes).
- **Config** `clipTools.wizard.llm`, `wizard.images` (`enabled` false by default,
  `maxCreditsPerClip`) and `wizard.sampleCharge` (`requester` default, or `platform`).
  Higgsfield images are charged at the model `priceUsd` with multiplier 1, and Higgsfield stays
  hidden until its keys are set. There are no Higgsfield voices (`media.higgsfield` has no voice
  config).

### Fixed
- Provider-failure refunds in `clip/jobs.ts` now list only the kinds whose refund failed.
- A write-ahead `pendingCharge` stops a retry from charging twice, for narration and AI images.
  Caveat: a crash before the ledger write can refund once too much, in the user's favour.
- `wizard.sampleCharge: 'platform'` lets the platform pay for voice samples.

### Not built or not tested
- The preview step is still a placeholder (`renderStill` was not built).
- Not tested: a browser, real providers (OpenRouter, Higgsfield, ElevenLabs), real Mongo balances,
  Docker, the Higgsfield success path, and real Ariakit dropdown interaction.

## [0.40.18] - 2026-11-28

### Fixed
- Production build of `packages/api` failed in `tsdown` (TS9007, isolatedDeclarations) because
  `createClipWizard` and `createVoiceSampler` had inferred return types. Both now have explicit
  return types.

## [0.40.17] - 2026-11-28

### Added
- **Clip wizard, phase 2a (`/clip`).** A dedicated clip builder page with a step indicator (topic,
  settings, storyboard, preview, render). Settings pick aspect ratio, target length and a narration
  voice with a play-sample button. The storyboard step edits each scene's narration and shows
  validation issues under the scene. The render step starts the job and shows the existing
  `MediaJob` card. Design, endpoints, credit rules and the phase list are in
  `docs/saas/clip-wizard-fa.md`.
- **`/api/clip/wizard` endpoints** (`packages/api/src/clip/wizard`): `GET config`,
  `POST storyboard/validate` (same validator as the chat tool, field-level issues),
  `POST voice-sample` (one fixed line, first sample per voice cached in memory so repeats are free,
  charged like one narration call) and `POST render` (credit held first, then the same job path as
  the chat tool). Errors use stable codes (`insufficient_credit`, `provider_failed`, `not_allowed`,
  `wizard_disabled`, `busy`, `invalid_storyboard`, ...); a provider failure leaves no charge or hold.
- **`clipTools.wizard`** (`enabled`, default false; `access: everyone | pack`, default `pack`,
  checked through the same `checkMediaAccess` as the media tools). The sidebar shows the clip
  builder button only when it is enabled (`clipTools.wizard` in the startup config). Enabled with
  `access: pack` in `config/librechat.saas.yaml`.

### Changed
- The chat clip tool and the wizard share `startClipJob` (`packages/api/src/clip/start.ts`), which
  holds credit and records the job. Tool answers are unchanged. `ClipNarrationService.reserve` and
  `ClipImageService.reserve` now also return a stable `code` on refusal.

### Not built yet (phase 2b)
- Storyboard drafting with a model picker, the in-wizard chat, image generation in the wizard,
  Higgsfield, and key-frame previews. The topic and preview steps carry labelled placeholders.
- Seen only through Jest and RTL: no browser, server or provider audio was available.

## [0.40.16] - 2026-11-28

### Added
- **Clip builder: pick the narration voice.** `clipTools.voices` is a catalogue of narration
  voices (`id`, Persian `label`, `lang`, `provider` `edge` or `openrouter`, `voice`, and `model`
  for `openrouter`). The model passes a catalogue id as `audio.voice`; no id uses the first voice
  of the clip's language, and an unknown id is refused with the valid ids. Without `voices` the
  three Edge voices apply and the worker request is unchanged.
- **`openrouter` narration (Gemini TTS and other `/audio/speech` models).** Each narrated scene
  is spoken in the API (`packages/api/src/clip/narration.ts`), billed like clip AI images (hold at
  tool time, provider cost else the estimate, nothing charged on failure, never twice on a retry)
  and sent to the worker as `audio.mode: "scenes"`. The worker lengthens short scenes to fit their
  audio and spreads caption timings over each line by character count. Insufficient credit or no
  media access is reported to the model at once and no job is created. New card error code
  `narration_failed`.
- **Clip voices: ElevenLabs Eleven v3 first.** In `config/librechat.saas.yaml` the default Persian
  voices are now ElevenLabs v3 via OpenRouter (Sarah, Alice, George, Brian), then Gemini Kore and
  Charon; Gemini Leda and Puck and Edge Farid are removed and Edge Dilara is the last, free
  fallback. Voice entries take optional `format` and `estimateUsdPerKChar` (hold per 1000
  characters; ElevenLabs is $0.00008 per character). Not verified audibly, and Gemini's Persian
  quality is unconfirmed.
- **Clip capacity.** `maxJobsPerUser` 3 and `maxConcurrent` 2; compose `REMOTION_MAX_CONCURRENT`
  defaults to 2 (reasoning in `docs/saas/clip-builder-fa.md`).
- **Refund on provider failure.** `MediaBilling.refund` writes a positive credits transaction. When
  the voice or image provider fails (`narration_failed`, `image_failed`) the clip job refunds its
  narration and AI image charges once and records `chargedCredits` 0; a later piece failing
  inside one narration line refunds that line's earlier pieces. A failed refund is logged and the
  charge stays on the job. Other failures keep their charges.

### Changed
- Card messages for `narration_failed`, `image_failed` and `insufficient_credit` say the provider
  failed with no charge, or that credit ran out and the user should top up from «خرید اعتبار».
  Tool replies for insufficient credit tell the model to send the user to top up.

## [0.40.15] - 2026-11-27

### Fixed
- **Canonical ClaudeTime gateway prefers timePack modelSpecs over a renamed packs row.**
  Live debug share `pkWK6SEa…` on 0.40.14 still denied holders with
  `reason: none_fail_closed` when `user.timePackEndpoint` and/or `balance.packs.endpoint`
  were `ClaudeTime3D` while time-* presets name `ClaudeTime`. Routing now resolves one
  gateway from modelSpecs first, normalizes the user field to it, and seats on that path.
- **Time-pack holders with a stale `timePackEndpoint` are seated everywhere.** The entitlement
  read by `getTimePackEntitlement` and the BaseClient recovery path now use the same derived
  gateway, so a rename no longer turns an active plan into `time_pack_required`.
- **Several time packs keep their own gateways.** A holder's own pack endpoint wins when a
  `timePack` spec serves it; only a row no spec serves (a rename) yields to the specs.
- **A refusal for an active plan no longer says "activate the plan".** The 403 body now carries
  `reason: plan_mismatch` when the user holds an active plan that does not cover the request,
  and the client shows a matching message. Time-pack requests never fall back to OpenRouter or
  token billing: they are seated or refused.

### Added
- `npm run migrate:time-pack-endpoint -- --from=ClaudeTime3D --to=ClaudeTime [--apply]` renames
  the stored gateway on users and balances (dry run by default). Optional: requests derive the
  gateway from the config regardless.

## [0.40.14] - 2026-11-27

### Fixed
- **Every time-pack turn uses the configured ClaudeTime gateway — one ingress/egress.**
  Live debug share `n57GWXj90…` on 0.40.13 showed `reason: none_fail_closed` because
  `userTimePackEndpoint` was a stale rename (`ClaudeTime3D`) while time-* specs and
  `balance.packs` name `ClaudeTime`. Admit/sync/initialize now normalize the user field
  to the pack's configured endpoint and force timePack specs onto that gateway — they
  never divert onto a renamed entitlement name.

## [0.40.13] - 2026-11-27

### Fixed
- **`time_pack_required` with `generationProtocolVersion` is now visible in debug shares.**
  Admit denies previously logged at `debug` or not at all, so shares with debug mode off
  looked like a key/401 problem or showed nothing. Every deny now WARNs with reason,
  endpoint, model, spec, and the user's timePack fields.
- **Blank `timePackEndpoint` on Balance/user no longer false-denies holders.** Sync and
  admit repair the endpoint from the matching `kind: time` pack (`claude-time` →
  `ClaudeTime`) so menu/badge expiry alone cannot leave ClaudeTime clicks returning
  `time_pack_required`.

## [0.40.12] - 2026-11-27

### Fixed
- **ClaudeTime upstream 401 is an ops/credential failure, not a post-#135 key swap.**
  After admit succeeds, `initializeAgent` still calls `getProviderConfig` /
  `initializeCustom` with `agent.endpoint` (`ClaudeTime`), so the Anthropic client
  receives `CLAUDE_TIME_KEY` + `CLAUDE_TIME_BASE_URL` — not empty
  `ANTHROPIC_API_KEY`. titleConvo uses the same `agent.endpoint` path. A gateway
  401 means those Coolify env values are wrong or rejected. Startup now errors
  loudly when custom-endpoint `${ENV}` placeholders are unset; missing-key throws
  name the env var; UI 401 copy tells admins to verify endpoint credentials.
  `includeReasoningHistory` lookup also prefers `agent.endpoint` after the SDK swap.
  Runtime ERROR / debug-share lines for sendCompletion, resumeCompletion and
  titleConvo 401s now name `ClaudeTime`, safe key present/length/fingerprint,
  baseURL host, and `NOT time_pack_required` so they cannot be misread as pack
  admit failures.

## [0.40.11] - 2026-11-26

### Fixed
- **ClaudeTime time-pack routing prefers `agent.endpoint` over the SDK `provider`.**
  After initialize swaps `provider` to `anthropic`, using `provider` for
  `resolveTimePackRoute` returned `none`, left `_timePackEntitlement` unset, and
  BaseClient still threw `time_pack_required` for holders. initializeAgent now pins
  the configured gateway name on `agent.endpoint` before the check and before the
  provider swap, and keeps that name through re-entry.

## [0.40.10] - 2026-11-27

### Fixed
- **ClaudeTime holders no longer get `time_pack_required` when admit misses the gateway.**
  Debug share `cr52fxNEMS4SqmimYeE5z9f52ZU7kCRG` showed BaseClient fail-closed at
  `sendReservedMessage` while credit Claude still worked. Seat admit could resolve the
  agents route instead of the `timePack` modelSpec preset, leave `_timePackEntitlement`
  unset, then refuse the turn. Admit now reads the ClaudeTime preset from the selected
  modelSpec and **never returns `none` for a timePack turn** (holder → seat; no pack →
  `time_pack_required`). initializeAgent and BaseClient attach a live user entitlement if
  admit still missed. Credit Claude / OpenRouter stays on `Balance.check`.

## [0.40.9] - 2026-11-26

### Fixed
- **ClaudeTime no longer silently bills credits when seat admission misses.** The unlimited
  models already called the ClaudeTime gateway, but when admission returned `none`
  (balance-only grant, or `balance.packs` without `kind: time`) BaseClient still ran
  `Balance.check` — so the turn looked unlimited while burning the credit balance. Time-pack
  endpoints are now fail-closed: sync entitlement from balance before admit; deny
  `time_pack_required` instead of falling through to credits; BaseClient refuses generation
  on a configured time-pack endpoint without `_timePackEntitlement`. OpenRouter credit models
  are unchanged.

### Changed
- **Holders see a separate `ClaudeTime` model menu** for unlimited Sonnet/Opus/Fable/Haiku.
  Credit-path `Claude` (OpenRouter) stays in its own group and still spends credits if chosen.
  Without the plan, the ClaudeTime group is hidden; with the plan, both groups are shown so
  the two paths cannot be confused.

## [0.40.8] - 2026-11-26

### Fixed
- **ClaudeTime turns no longer reserve credit balances when the user holds an unlimited
  plan.** A production debug share showed `ClaudeTime` + `claude-fable-5-1` invoking the
  Anthropic gateway while `[Balance.check] Reserving token cost` still ran and no
  `[timePack] seat acquired` line appeared — seat admission had returned `none`, so
  `_timePackEntitlement` stayed null. Admission now still seats an entitled user when
  `balance.packs` lost `kind: time` (admin override), routing uses the entitlement's
  endpoint, and `resolveTimePackTarget` prefers `agent.endpoint` over the post-init SDK
  `provider` (`anthropic`).

## [0.40.7] - 2026-11-26

### Fixed
- **Debug share can show whether a turn used the ClaudeTime path.** Successful time-pack
  admission and `time_meter` recording logged nothing at debug level, so a share with only
  MCP/config noise could not prove (or disprove) unlimited-plan usage. Admission now logs
  seat acquire / deny / rate-limit, and usage logging records metered ClaudeTime turns
  (no credit spend) versus charged off-pack rows — visible when admin debug mode is on.

## [0.40.6] - 2026-11-26

### Fixed
- **Time-pack capacity counters no longer look permanently empty for holders.**
  `GET /api/balance/time-pack/status` now syncs a balance-only Claude time grant onto
  `user.timePack*` before reading entitlement (same repair as `/api/balance` and
  `/api/config`), so a grant that had not yet been copied no longer answers
  `{ active: false }` while the flame is lit. The holders label now says how many people
  are using a seat right now, not “on the plan”, and the status poll runs every 3s so a
  short ClaudeTime generation is not missed between 15s ticks. Counters still only move
  on the ClaudeTime path (`time-*` specs); OpenRouter / Gemini turns correctly stay at zero.

## [0.40.5] - 2026-11-25

### Fixed
- **Granted Claude time packs no longer leave users on OpenRouter Claude.** The balance badge
  reads the Balance record, while model-spec filtering and seat admission read `user.timePack*`.
  When those disagree, the selector keeps credit Claude (`group: 'Claude'` → OpenRouter) and
  hides ClaudeTime — or ClaudeTime is refused with `time_pack_required`. Startup `/api/config`
  and `/api/balance` sync an active balance entitlement onto the user before filtering; a denied
  ClaudeTime turn syncs once and retries; grants repair a refused user copy (same revision, then
  force if the user still has no active entitlement); legacy Balance rows without
  `timePackRevision` still sync; Balance CAS matches missing time-pack fields on DocumentDB; the
  client refetches forever-cached startup config once per mismatch so the menu can switch to
  ClaudeTime. Seat busy/rest and gateway empty responses are separate failures (see 0.40.1 / #125).

## [0.40.4] - 2026-11-23

### Fixed
- **Payment credits, time-pack grants and the payment ledger index work on Amazon DocumentDB
  5.0 again.** 0.40.2 and 0.40.3 wrote the time-pack extension (#121) and the payment credit
  (#123) as aggregation-pipeline updates and built the unique payment ledger index (#122, #123)
  with a raw `createIndex`. DocumentDB 5.0 rejects pipeline updates, and it rejects a second
  index build on a collection while one is running, so on that engine a paid order's credits and
  a time-pack grant failed, and the ledger index could fail to build. Both writes now use
  classic update operators only:
  - A time-pack grant reads the balance, computes the new expiry (the days added to the later of
    now and the current expiry on the same endpoint), and writes it with a compare-and-swap that
    matches only while `timePackRevision`, the expiry and the endpoint still hold the values it
    read. A grant that loses the race re-reads, up to 10 attempts, so two grants at once still
    add both durations and get distinct revisions.
  - A payment credit is still one write that matches only while the order's marker is absent
    (a plain-string marker still counts as present), so it lands exactly once under retries,
    races and crashes. The marker list, the negative-balance clamp at zero and the pack
    allotment are computed from a read; the write's filter also requires the new
    `appliedCreditsRevision` field (bumped by every credit and every settlement), the
    `packGrantedAt` read, and the exact `tokenCredits` read whenever the write sets the balance
    instead of incrementing it. Retention and the marker limit behave as in 0.40.3: settled
    markers age out, unsettled ones never do, and the oldest settled markers are dropped first
    at the limit. A write that loses a race re-reads, up to 10 attempts, then fails with an
    error that payment reconciliation retries.
  - The ledger index is built through `buildIndexWithRetry`, which waits while another build
    holds the collection and retries transient errors. Duplicate entries are still logged by
    marker and the build is retried after the same one-minute-doubling-to-30 backoff.
- **`npm run verify:prod` runs the DocumentDB compatibility guard**
  (`packages/data-schemas/src/methods/documentdb.spec.ts`). The test suites run on
  `mongodb-memory-server`, which accepts these constructs, and no other gate ran the guard.

## [0.40.3] - 2026-11-23

### Fixed
- **A paid order adds its credits exactly once, whatever step fails.** When the ledger entry
  landed and the balance update then failed, the retry treated the entry as complete and the
  order's credits were missing for good; a lost acknowledgement of the balance update could
  also add them twice. The ledger entry is now written `applied: false`; the credits, the pack
  fields and the order's marker reach the balance in one write that matches only while the
  marker is absent; then the entry is marked applied. A retry, a reconciliation pass or a second
  lease holder finishes whatever step is missing and never adds the credits again. A ledger entry
  without the flag (written by an earlier version) counts as applied and is logged when it
  completes an order, so an admin can check that balance.
- **The balance keeps a bounded set of credit markers.** Each marker is `{ id, at }` and is
  settled once its ledger entry is marked applied. The write that adds a credit also drops
  markers settled more than `payments.creditMarkerRetentionHours` ago (default 168, minimum 1)
  and keeps at most `payments.creditMarkerLimit` markers (default 1000, minimum 10), dropping the
  oldest settled ones first, so a heavy buyer's balance document stays far below MongoDB's
  16 MiB limit. A marker whose ledger entry is not yet applied is never dropped by age. Every
  credit attempt reads its ledger entry immediately before the balance write and skips the write
  when the entry is already applied, so a dropped marker cannot let a retry add the credits again.
  A plain-string marker counts as present and is rewritten as an unsettled marker.
- **The payment ledger index is retried after duplicates are removed.** When existing duplicate
  entries refuse the unique index, they are logged by marker and the build is tried again on a
  later payment call after a backoff of one minute, doubling to 30, instead of only after a
  restart. Exactly-once no longer depends on the index.

## [0.40.2] - 2026-11-23

### Security
- **A forged "canceled" return can no longer close a paid order.** The payment callback is
  unauthenticated, and a Zarinpal `Status=NOK` or IDPay status 7 return closed the order as
  canceled without asking the gateway, for good. Every non-OK return is now verified and closes
  the order only when the gateway reports it unpaid; an OK return for an order closed as unpaid
  is verified again; and reconciliation re-verifies such an order once after its expiry while it
  is younger than `payments.reverifyClosedMinutes` (default 1440, 0 turns it off).
- **The payment callback is rate-limited per address** (`rateLimits.paymentCallback`, default 60
  per minute). A refused buyer lands on the pending result page with `rate_limited`.
- **The browser and site-mcp egress refuse IPv4-translated (`::ffff:0:0:0/96`) and
  IPv4-compatible (`::/96`) IPv6 addresses**, which reached loopback before
  (`::ffff:0:7f00:1`, `::7f00:1`). Both services carry one byte-identical `blocklist.mjs`, and
  `npm run verify:prod` fails when the copies differ.
- **`CODEAPI_EXECUTION_MANIFEST_PRIVATE_KEY` is required.** The compose default was an Ed25519
  key committed to the repository; a deploy without the variable now fails. Generate a new pair
  as `docs/saas/DEPLOY_COOLIFY.md` describes and change the matching public key with it.
- **Compose images are pinned by digest.** `ollama/ollama:latest`,
  `librechat-rag-api-dev-lite:latest` and the five code-interpreter images
  (`${CODEAPI_IMAGE_TAG:-main}`) use the digest their tag resolved to on 2026-11-22, so today's
  images keep running and upstream pushes no longer change the deployment. `CODEAPI_IMAGE_TAG`
  still overrides the code-interpreter pins; `verify:prod` fails on a `latest`/`main` default
  without a digest.
- **An admin-set password retires the old tokens.** It now writes the same credential update as a
  password reset (`credentialsChangedAt`, staged 2FA cleared), ends the sessions and waits for
  the cached user to be evicted. When ending the sessions fails, the answer says
  `sessionsEnded: false` and the dialog shows a warning instead of a plain success.

### Fixed
- **A payment credit that failed half-way is finished on retry.** When the ledger entry landed
  but the allotment fields or the user's pack did not, the retry skipped them for good; it now
  sets them, unless a newer grant already owns them.
- **A payment is credited once even when two claims race.** The ledger's payment marker is a
  unique partial index (built before any payment write; existing duplicates are logged and leave
  crediting unguarded rather than stopping it), and a duplicate-key refusal counts as credited.
- **The public packs page lists only the packs checkout sells**: no time packs and no pack
  without whole credits.
- **A catalogue image model without a token price is never free.** Reported tokens at a zero
  price fell to a zero charge; they now fall to the estimate.
- **A finished background video (Higgsfield or OpenRouter) is charged once.** A failed completion
  write or a re-claimed lease could deliver and charge it again.

## [0.40.1] - 2026-11-22

### Added
- **Unlimited Claude plan (time packs, shipped in #116–#119 without an entry).** A `kind: time`
  pack grants Claude on its own endpoint (`ClaudeTime`, `time-*` model specs) for
  `durationDays` without spending credits; a re-grant before the end adds to the remaining days.
  Generations share a pool of `balance.timePack.maxSeats` (4) with `maxSeatsPerUser` (1) each.
  When the pool is full, the heaviest user over `oversellMinMeteredCredits` in the fixed
  `usageWindowHours` window loses the seat of that one generation and rests `restMinutes`.
  Covered usage is written to the ledger as `time_meter` and metered for fairness; other models
  in the same turn are charged as usual. Without an active plan the endpoint answers
  `time_pack_required`.

### Fixed
- **A crashed generation no longer keeps its seat.** Each generation holds a lease that a
  heartbeat renews every `leaseSeconds / 3` (`leaseSeconds`, default 120); expired leases are
  dropped before every admission, in Redis and in memory. Before, a process that died
  mid-generation left the user «held» and the pool a seat short.
- **Oversale is one atomic step** and stops only the generation that held the seat, not the
  holder's other chats; a request arriving meanwhile can no longer take the freed seat.
- **No server-side bypass of the plan.** Ordinary chats were held back only by
  `modelSpecs.enforce`; saved agents, scheduled runs and subagents on `ClaudeTime` were not
  checked. They now get `time_pack_required` before any work.
- **Billing inside a plan turn.** Subagents, summarization, memory and titles on other models
  were metered instead of charged; titles finished after the seat was released were charged
  instead of metered. A model allowlist no longer matches a request without a model.
- **Off-plan calls of a plan turn pass the balance check before they run.** A plan turn skips
  the up-front credit reservation only for the covered Claude call. With `balance.enabled`,
  every other model call of the turn reserves its prompt at its own model's rate first, as a
  normal chat does: the memory agent is skipped when the user cannot pay for it; a subagent is
  denied with `token_balance` and the parent answer continues; an off-plan handoff or parallel
  agent fails the turn with `token_balance` before the run starts; an off-plan title, activity
  label, phase summary or reasoning label is skipped (logged; the placeholder or fallback title
  stays); an off-plan summarization fails the turn with `token_balance` instead of running, and
  the conversation history is kept; the Gemini image tool answers the model with
  `token_balance` instead of generating. Before, a user with no credits got these calls for
  free, because the debit afterwards was clamped at zero. A resumed turn (tool approval) runs
  without any up-front check, for plan and non-plan users alike.
- **Two grants of a plan at once both count.** Two concurrent grants for one user read the
  same expiry and wrote the same extension, so one grant's days were lost. The expiry is now
  extended by the database in one write (`max(now, current expiry) + durationDays`), and the
  copy on the user record applies only over an older grant, so the two records agree.
- **Redis errors** admitted without any limit. They now use the process pool
  (`timePack.redisFailure: memory`, default) or refuse (`reject`).
- `maxSeatsPerUser` is enforced; the meter's increment and expiry are one step; a second tab
  is answered «held» without logging a violation toward a ban.
- `config/librechat.saas.yaml` is parsed through the boot config loader in
  `npm run verify:prod`, so a bad value fails before deploy (0.38.13, #117).

## [0.40.0] - 2026-11-22

### Changed
- **The clip builder is a storyboard motion studio.** The 12 "style films" were the vendored
  animation-styles pack: each was a fixed 5-second story about a kettle pouring chai into a cup,
  with the user's text as a caption, so a clip about energy showed a kettle. They are removed
  from the tool, the themes and the worker (legacy theme ids map to a new theme with a note).
  `create_remotion_clip` now takes a typed storyboard: 14 scene types (`hook`, `stat`, `chart`
  bar/line/pie/donut, `icons`, `steps`, `timeline`, `compare`, `quote`, `image`, `split`,
  `list`, `location`, `cta`, `logo`), each with its own fields, validated on the api and the
  worker with exact field paths in the error. Six themes (`midnight`, `aurora`, `daylight`,
  `sunset`, `editorial`, `neon`) on noise-driven gradient meshes with light sweeps and accent
  shapes; fade, slide, wipe, flip and clock-wipe transitions that never draw two scenes' text
  over each other (fade runs out, then in, over a continuous background; slide, wipe and clock
  wipe give each scene its own part of the frame; flip shows one face); measured auto-fit
  text that never overflows; RTL layout, Persian digits and Vazirmatn for Persian, Inter for
  Latin; safe areas for 9:16, 4:5, 1:1 and 16:9. Clips run up to 90 s by default
  (`clipTools.maxDurationSec`, hard cap 180).
- **Rendering no longer holds the chat request.** The tool records a background `MediaJob`
  (kind `clip`) and returns at once; the chat card shows the stage, percent and a «توقف» button,
  and the MP4 replaces it when ready. One clip job per turn (keyed by the turn's response
  message, so it holds across tool batches) and per user at a time; a second or parallel call
  gets a clear message without a second card, and the tool tells the model not to retry on its
  own. The tool refuses at call time audio the worker cannot decode and images plus audio over
  `clipTools.maxAssetMb` (55), with a message the model can act on.
- **Submits are safe to retry.** The job's worker capacity is checked before anything is made.
  Each AI image is generated once, saved as the user's file and recorded on the job, so a busy
  worker, a failed submit or an api restart never generates or charges it again; the job's
  `chargedCredits` holds the real charges. The submit carries the job id as an idempotency key
  and the worker returns the job it already has for it. Every 4xx except 429 ends the job with
  a stable code (`assets_too_large`, `invalid_storyboard`, `unavailable`); 5xx and network
  failures retry with doubling waits up to `clipTools.submitRetries` (3).
- **AI image credit.** The tool's hold for the AI image estimate stays on the job until its
  images are made; each generation re-checks media access and holds its own estimate, and a
  user who can no longer pay gets `insufficient_credit` and no image or charge.
  Worker calls are short (the 0.39 synchronous render hit undici's 300 s header timeout while
  the worker allowed 420 s); the render budget (`renderTimeoutSec`) travels with each job.
  Cancel (`POST /api/media/jobs/:id/cancel`, clip jobs only) and the deadline stop `renderMedia`
  through its cancel signal; a failed worker cancel is retried once and logged. A finished or
  failed job keeps no storyboard.
- **Worker capacity.** One job at a time by default; each job's frame concurrency follows the
  container's CPU limit. Accepted jobs keep their assets in their work dir, not in memory;
  stale work dirs are removed at startup; a body over `REMOTION_BODY_LIMIT_MB` gets a 413. `docker-compose.yml` defaults: `REMOTION_MAX_CONCURRENT=1`,
  `REMOTION_CPUS=6`, `REMOTION_MEMORY=8g`.

### Added
- **Topic-relevant visuals.** Tabler Icons (MIT, 4,964 outline icons) bundled offline; unknown
  names fall back to a sparkle with a warning. Scene images from the user's files and images
  generated in the chat, opt-in AI images through the image tool's path and ledger
  (`clipTools.aiImages`, `maxAiImages`), and Pexels stock photos with an on-screen credit when
  `PEXELS_API_KEY` is set.
- **Narration and music.** Per-scene Edge TTS (edge-tts 7.3.1 through its library with
  `WordBoundary`, since the CLI writes only sentence subtitles) with word-synced, highlighted
  captions; scenes stretch to fit their narration. Three CC0 background tracks generated by
  `deploy/remotion/scripts/music.mjs`, ducked under the voice. Uploaded audio still works.
- **Preview.** `preview: true` returns key frames (`renderStill`) as images before a render,
  within `clipTools.previewTimeoutSec` (120, capped on the worker by
  `REMOTION_STILLS_TIMEOUT_MS`); a hung preview is cancelled and frees the preview slot.
- **Quality gates.** Worker tests render every scene type in Chromium and fail on blank frames,
  text overflow, missing Persian glyphs (from the fonts' cmap) and unknown icons, plus a full MP4.
- New `clipTools` fields: `maxScenes`, `maxJobsPerUser`, `renderTimeoutSec`, `queueTimeoutSec`,
  `preview`, `previewTimeoutSec`, `previewStills`, `maxAssetMb`, `submitRetries`, `captions`,
  `music`, `aiImages`, `maxAiImages`, `stockImages`, `maxStockImages`.
- `verify:prod` checks that `deploy/remotion/src/tts.py` calls `edge_tts.Communicate` with
  arguments the pinned edge-tts accepts (`ARG EDGE_TTS_VERSION`, signature recorded in
  `scripts/edge-tts-api.json`); the worker image runs the same check against the installed
  package.
- Clip diagnostics in the debug share hold codes, counts and lengths only, never stock
  queries, prompts or provider messages.
- `docs/saas/clip-builder-fa.md`; the `clip-builder` skill is rewritten around brief, outline,
  one render; the `animation-styles` skill is removed.

### Fixed
- **Debug share masked stack frames as emails.** `maskShareLogText` read a scoped package path
  such as `(file:///app/node_modules/@remotion/renderer/x.js:10:5)` as `local@domain.js` and
  replaced the frame with `[REDACTED_EMAIL]`. Frame locations stay readable; tokens and real
  emails inside them are still masked.

## [0.39.2] - 2026-11-20

### Fixed
- **`create_remotion_clip` never reached the model.** The clip tool definitions were not
  registered in the tool registry (`getToolDefinition`), so `loadToolDefinitions` dropped the
  tool as `no_registry_definition`. Registry coverage and end-to-end tests now cover every
  feature tool list.

### Added
- **`npm run verify:prod` production build guard.** Builds `data-provider`, `data-schemas`,
  `api`, `client` and `chat` in `Dockerfile.multi` order (so tsdown isolated-declaration errors
  such as TS9011 fail locally), runs the tool registry specs and the Remotion worker tests, checks
  compose builds, Dockerfile COPY sources and that every `apt-get install` package exists in the
  base image's Debian/Ubuntu suite. Image builds report `SKIPPED: docker daemon unavailable`
  when there is no daemon. Runs in `.husky/pre-push` and as the slow `prod-build` static check.

## [0.39.1] - 2026-11-20

### Fixed
- **Production image build failed at `@librechat/api`.** `buildRemotionShareSection` in
  `packages/api/src/debug/share.ts` had an untyped default parameter (`maxBytes = ...`), which
  the tsdown declaration emit rejects under isolated declarations (TS9011). The parameter is now
  annotated `number`.

## [0.39.0] - 2026-11-20

### Added
- **Remotion diagnostics.** The worker now has authenticated `GET /status` (bundle, self-checks,
  effective config, memory, counters, last jobs) and `GET /logs` (its own log ring) and the
  public `/health` reports `ready` and the bundle state. Render errors carry `stage`, `detail`
  and `jobId`; successes carry `timings` and `warnings`.
- **`remotion` section in the debug share link** (`GET /api/debug/share/:code`): worker health,
  `/status`, the worker's last log lines, the API's clip tool events (kept even with debug mode
  off, never message text or media), and plain-language hints (missing env vars, token mismatch,
  failed bundle, memory near the limit, full queue, missing edge-tts or Chromium). Every string
  is masked and the section stays under about 60 KB.
- The clip tool logs `[clip]` lines (invoked, worker error with code/stage/jobId, saved) and
  traces `clip.render` and `clip.equip` in debug mode. The tool reply tells the model the worker
  error code and warns when TTS failed so the clip has no voice.
- A drift test reads the worker's theme lists and caps from disk and fails if they diverge from
  the API's.

### Fixed
- Uploaded audio failed in the worker because of a `file://` URL; it is now served over local
  HTTP.
- A failed bundle build was cached forever; the bundle is retried and warmed at startup.
- Style films were forced to 5 s. They now loop to the requested length (up to 15 s, 6 s for the
  3D themes brick-toy and claymation, which render on a CPU software rasterizer).
- Caption fade crash in style films.
- Worker concurrency defaults to one render at a time and one render thread, and a job timeout
  (7 minutes, code `timeout`, HTTP 504) replaces hung renders; the API waits 8 minutes and tells
  a timeout from a connection failure.
- Removed the unused `remotion.config.ts`.

## [0.38.26] - 2026-11-18

### Fixed
- **Clip skill text without `create_remotion_clip`.** Feature builders (کلیپ‌ساز /
  مقاله / اسلاید) are no longer model-invocable via the `skill` tool or catalog —
  loading SKILL.md mid-turn could not add tools to the graph, so the model fell
  back to Remotion source. Start them from Builders / «ساختن». Sticky
  `ephemeralAgent.clip` survives skill-chip drain and unrelated skill staging;
  same-turn `manualSkills: ['clip-builder']` also equips the tool in `load.ts`.

## [0.38.25] - 2026-11-18

### Fixed
- **Composer shows equipped builders and categorizes create vs builders.** Article /
  slides / clip sit in a new «Builders» palette section (above chat Tools), and
  active create/builder chips stay on the bar after staged skills drain — so
  کلیپ‌ساز remains visibly equipped and `create_remotion_clip` stays opted in.
  The `$` skill picker also reconciles feature-tool flags (Persian calendar, etc.)
  the same way as the palette.

## [0.38.24] - 2026-11-18

### Changed
- **Clip themes trimmed to catalog-backed looks only.** Removed approximate / duplicate /
  HiveGPT-extra themes that did not have a distinct real Remotion film (`dan-koe`, `synthwave`,
  `sumi-ink`, `isometric`, `glow-atom`, `comic-art`, `lego`, `ps2`, …). Selectable style films are
  now the twelve themes mapped 1:1 onto [deenukhan/animation-styles](https://github.com/deenukhan/animation-styles)
  compositions, plus brand slides. Unknown former ids fall back to `brand-dark`.

## [0.38.23] - 2026-11-17

### Added
- **Full Remotion style films for every non-brand clip theme.** Vendored the MIT
  [deenukhan/animation-styles](https://github.com/deenukhan/animation-styles) Remotion pack
  (39 SVG/canvas looks) into `deploy/remotion/src/animation-styles/`, added HiveGPT extras
  (Dan Koe, Synthwave, Glow Sketch, ZackD, Noir Comic, Comic Art, CGI Motion, CRT Vector,
  Knitted Puppet, Domino Reveal), and mapped all 32 animation themes onto real style
  compositions via `HiveGPTStyledFilm` (1080×1350, caption/brand overlay). Brand shells still
  use text slides. New deployment skill `animation-styles`.

## [0.38.22] - 2026-11-17

### Added
- **Twenty-two more Remotion animation styles on کلیپ‌ساز.** New themes include
  `woodblock-print`, `noir-comic`, `cartoon-1930s`, `brick-toy`, `clay-diorama`, `crt-vector`,
  `knitted-puppet`, `sumi-ink`, `isometric`, `paper-cut`, `data-chart-3d`, `synthwave`,
  `explainer-3d`, `maths-diagram`, `cartoon-explainer`, `domino-reveal`, `glow-atom`,
  `blueprint`, `mosaic`, `watercolor`, `threejs-3d`, and `claymation`, each with Remotion
  decorations. Aliases: `neon-synth` → `synthwave`, `paper-cutout` → `paper-cut`,
  `ink-wash` → `sumi-ink`. Duplicates already covered (`pixel-art`, `ps2`) are not re-added.

## [0.38.21] - 2026-11-17

### Added
- **Ten Claude animation styles on the Remotion clip builder.** Besides `brand-dark`,
  `brand-light` and `ugc`, `create_remotion_clip` and the «کلیپ‌ساز» skill accept
  `comic-art`, `cgi-motion`, `lego`, `chalkboard`, `pixel-art`, `flat-vector`, `zackd-films`,
  `glow-sketch`, `ps2` and `dan-koe` — each with its own Remotion colors, type and decorations
  (halftone, brick studs, chalk dust, scanlines, orbit stick figure, …). Scene types stay
  title / bullets / closing.

## [0.38.20] - 2026-11-17

### Fixed
- **Coolify deploy of the Remotion clip worker.** `deploy/remotion/Dockerfile` installed
  `fonts-vazirmatn` from apt on `node:20-bookworm-slim`, but that package is not in Debian
  bookworm (`E: Unable to locate package fonts-vazirmatn`), so the compose build failed and
  HiveGPT stayed on 0.38.18. The image now vendors Vazirmatn (SIL OFL) under `fonts/` and uses
  Noto from apt.

## [0.38.19] - 2026-11-17

### Added
- **Clip builder («کلیپ‌ساز») in «ساختن».** Ordinary chats can stage the `clip-builder` skill and
  call `create_remotion_clip` to render a short branded MP4 on the new `remotion` Docker service
  (max 30s, 720p, at most 2 concurrent renders with a queue). Audio may be none, free Edge TTS, or
  an uploaded file. Building a clip does not charge credits beyond the conversation's tokens.
  Configure with `clipTools` in yaml and `REMOTION_SERVICE_URL` / `REMOTION_SERVICE_TOKEN`.

## [0.38.18] - 2026-11-14

### Added
- **Admin-only local coding model beside the general uncensored Qwen.** Spec `local-coder`
  (`LocalCoder` / `hivegpt-coder`) uses `huihui_ai/qwen2.5-coder-abliterate:32b`. It does not
  replace «بدون سانسور»: for general chat keep that; for code pick this. Ollama still loads one
  model at a time (`OLLAMA_MAX_LOADED_MODELS=1`), so the first call after switching may take tens
  of seconds. Set `LOCAL_MODEL_CODER=none` to skip the download. Default context 16k.

## [0.38.17] - 2026-11-14

### Fixed
- **Large MCP tool sets no longer ride every LLM call by default.** When `deferred_tools` is on
  and an agent (including ephemeral model-spec chats) attaches eight or more MCP tools without
  setting `defer_loading` on any of them, those tools are deferred and discovered through
  `tool_search`. Before, Claude Opus + سامانه ویک سیگنال (and other MCP servers) sent ~27 tool
  schemas on every agent step, which could burn a large share of a starter pack in one
  multi-step reply. Explicit per-tool `defer_loading` still wins; sets below the threshold stay
  eager.

### Added
- **Admins can set a new password for a user** («تعیین رمز جدید» in the users list), for an
  account that cannot sign in and cannot recover its password (no email service, password reset
  off, or a sign-up repeated with another password). The user's sessions end. Changing an
  admin's password needs role management.

### Changed
- **NewsWatch is shown as «سامانه ویک سیگنال»** in the chat tools, its setup guide and docs.
- **The admin debug share link now carries recent log lines.** Warnings and errors are kept
  at all times (last 300 per process), and every line at the chosen level while debug mode is
  on. The link shows the last two hours, at most 300 lines, re-redacted (tokens, keys, cookies
  and emails removed, IPs cut to `a.b.x.x`). It is rebuilt each time it is opened, so it shows
  what happened after it was made.
- **Sign-in and sign-up log lines say which account and what happened:** a failed sign-in
  names the user ID and the reason (wrong password, no password, unknown email); a repeat sign-up
  with a used email is a warning saying nothing changed; a new account logs its ID.
- **Public «بسته‌ها» page at `/packs`**, before sign-in: every pack, its price in the display
  currency (same formula and live rate as checkout), what it includes, and a buy button that
  signs the visitor in and opens checkout with the pack chosen. Linked from the sign-in page.
  Served by `GET /api/config/packs` (no admin notes).
- **Setup guide when a user picks WordPress, cPanel or NewsWatch.** A new operator-only MCP
  server field, `setupHelp`, is shown above the fields in the connect dialog; the three servers
  explain what to prepare (plugin, application password, API token) and where to find it.

### Fixed
- **After signing up, the user lands on the email sign-in with the email filled in.** Before,
  the page went to `/c/new`, bounced to sign-in and opened the mobile form, so a new email
  account looked as if it could not sign in. The notice also says that an email that already
  had an account keeps its first password.
- **Users connect their own WordPress, cPanel and NewsWatch in the chat tools.** Each user
  enters their own values once (stored encrypted); a new internal service, `sitemcp`
  (`deploy/site-mcp`), carries each request and reaches public addresses only, follows no
  redirects and stores nothing.
  - **WordPress** goes through the site's official «MCP Adapter» plugin (WordPress 6.9+) with
    the user's application password, so WordPress's own permissions apply.
  - **cPanel** offers 17 curated UAPI tools (account, domains, DNS read, email accounts, files,
    SSL, backups). Cron, SSH keys, API tokens and Git deploy are left out; every change needs
    `confirm: true` after the user approves.
  - **NewsWatch** is read only, with a personal token created in NewsWatch; set
    `NEWSWATCH_MCP_URL` on the `sitemcp` service.

### Changed
- **The shared Higgsfield account is its own per-user switch.** «حساب مشترک Higgsfield» in the
  admin users list (and bulk access) grants it; admins always have it, and packs or «رسانه»
  (`mediaAccess`) no longer do. Users who had it through a pack lose it until an admin allows
  them. `sharedOAuth.allow` is gone.
- **The shared Higgsfield account is chosen in the admin panel** (Service status → Higgsfield),
  stored as a deployment-wide override; `HIGGSFIELD_SHARED_OWNER_EMAIL` is only a fallback.

### Added
- **Higgsfield in Service status:** whether `HIGGSFIELD_API_KEY_ID`/`HIGGSFIELD_API_KEY_SECRET`
  are set, and whether the shared account is chosen, exists and has connected.

### Fixed
- **A user's own Higgsfield connection wins over the shared one**, and the shared one is used
  only once its owner has connected; before, a user allowed on it could never connect their own.
- **Higgsfield env vars reach the `api` container** under the Coolify compose.
- **Persian MCP server titles with ZWNJ (نیم‌فاصله) pass config validation.**
- **The credit warning comes back after a new pack is bought.** Dismissing the "you have used
  90% of your credit" or "you are out of credit" notice hid it for good, because the dismissal
  was remembered by its tone alone and every pack spends the same two tones: the user never saw
  the warning again, in any later pack. The dismissal is now remembered per grant — the pack and
  when it was granted — so a new pack warns again, while the same pack keeps its dismissal as
  the share spent grows.
- **A live FX rate that stops refreshing can no longer price packs forever.** Readings older
  than `interface.currency.live.maxAgeMinutes` (default two days) are no longer used; the yaml
  `rate` is the fallback until a fresh reading arrives.
- **Payment "this month" follows the Jalali calendar in Tehran.** Spend windows used `Intl` day
  digits, which break when the runtime formats Persian with non-Latin numerals; the bound now
  comes from the Solar Hijri calendar so the month starts on the 1st in Tehran.
- **Admin billing margin uses the OpenRouter markup.** Provider-cost estimates no longer take
  the first custom endpoint that sets any `priceMultiplier`; they prefer the endpoint named
  `OpenRouter`.
- **Pack sale prices match what gateways charge.** Client labels and the server rial amount
  share one formula, including the final round-up to a multiple of ten rials.
- **Admin grant dialog shows the sale price in the display currency** when one is configured,
  with USD as the second line (and a single USD line when the display currency is already USD).
- **Persian holiday enrichment skips invalid dates** instead of casting a null Julian day to a
  number and returning `NaN` weekday/gregorian fields.
- **Persian text normalize no longer treats the whole input string as a regex capture group**
  when counting replacements.

## [0.38.16] - 2026-11-08

### Added
- **«مدل عکس» in the composer's `+` menu.** It opens a picker with search by name, maker or
  «فارسی». The models suggested for Persian text come first, and each shows what one picture
  holds from the user's credit, markup included. The pick applies to this chat
  (`ephemeralAgent.image_model`) and is saved on the account (`personalization.imageModel`,
  `PATCH /api/user/preferences`), so it is the default on every device. Generating with a model
  saves it too. A user with no saved model gets `mediaGeneration.image.model`.
- **A Higgsfield switch in the `+` menu**, for each chat. On adds the Higgsfield MCP server and,
  when its keys are set, the Higgsfield API tool. Off leaves both out. A user can still pick the
  MCP server themselves. The row appears only when one of Higgsfield's ways is set up.

### Changed
- `generate_image` picks the model in this order: the one the user named in the chat, this
  chat's pick, the saved choice, then the default. A pick or saved choice the deployment no
  longer offers falls back to the default without an error. The chat model is told which model
  is current.

## [0.38.15] - 2026-11-08

### Added
- **Any OpenRouter image model, chosen by the user.** With `mediaGeneration.image.catalogue`,
  the server reads the media endpoint's image models (`/models?output_modalities=image`, only
  those served on `/images`, every `refreshHours`). `generate_image` takes a `model`: an exact
  id, or a name the user typed; one that matches several returns the closest ids so the model
  asks the user, and an unknown one makes and charges nothing. `persianText` marks the models
  suggested for Persian text in the picture, `exclude` hides models, and `/api/media/status`
  lists them as `imageModels`. The default is `image.model`; the model never switches on its own.
- **Each model holds its own estimate.** `estimates` per model, else the catalogue's price per
  output token x `estimateTokens`, else `estimateUsd`. The charge stays the reported cost; when
  only tokens are reported they are priced from the catalogue, and the estimate is charged only
  when neither is reported (logged as a warning).

### Changed
- HiveGPT's default image model is `openai/gpt-image-2`, with the catalogue on.

### Fixed
- Auto-discovered model specs no longer carry `executeCode: true`; 0.38.14 removed it from the
  written specs only.

## [0.38.14] - 2026-11-08

### Fixed
- **Browser, media and API grants never reached the composer.** `GET /api/user` used its own
  field allowlist without `browserAccess`, `mediaAccess`, `apiAccess`, `attachVmAccess` and
  `packId`, so the client could not see a grant given on the admin page and hid the agent
  browser and the API settings for everyone but admins. It now uses the shared
  `sanitizeUserForResponse` from `@librechat/api`.
- **A MANAGER saw no memories, skills or MCP settings.** The client loaded only the USER and
  ADMIN roles and custom ones, so every permission check for MANAGER found no role and answered
  false. Any role other than USER and ADMIN is now loaded by its own name.
- **«اجرای کد» turned itself on in every chat, and broke the local Gemma model.** 24 model
  specs still had `executeCode: true` after the Code Interpreter sandbox was removed (0.38.7),
  so every chat sent the code tool to a service that no longer exists, even with the chip off,
  and Ollama refused the local chat because Gemma 3 does not support tools. The flag is gone from
  the specs; `runCode` and the `execute_code` capability stay for Attached VM agents.
- **AI debug share reported the browser off.** It read `appConfig.browser`, but the yaml lives
  under `appConfig.config`; it now uses `getBrowserStartupConfig`.

### Changed
- **The slide builder and the article wizard always run their steps.** The two tools tell the
  model to load their skill first and ask the brief with the question form before building,
  and both skills now always ask about pictures (none, generated, or the user's own) and say
  so when picture generation is refused.

## [0.38.13] - 2026-11-04

### Fixed
- **Coolify `api` crash-looped on config load.** `personal-workers.baseURL` was
  `'${LIBRECHAT_CODE_BRIDGE_BASEURL}'`, which Zod's `.url()` rejects before any
  runtime expansion, so the process exited with "Invalid custom config file" /
  "Exiting due to invalid configuration". The schema now expands `${VAR}` the
  same way MCP OAuth URLs do, and the saas yaml uses the public HTTPS bridge URL
  literally so Coolify can omit that env from the api container.
- **`code_file` could not resolve MinIO on Coolify.** Clients called `codeminio`
  via a Compose network alias on service `code_minio`; Coolify often drops
  aliases, so DNS failed with `getaddrinfo ENOTFOUND codeminio`. The storage
  service is now named `codeminio` so service DNS and the Silo Host header match.

## [0.38.12] - 2026-11-04

### Fixed
- **Attached VM paired but every shell command failed.** On Ubuntu, Anthropic SRT's
  nested `apply-seccomp` helper often cannot get `CAP_SYS_ADMIN` inside bubblewrap
  (AppArmor / capability bounding set), so even `echo` / `git --version` abort with
  `setgroups … CAP_SYS_ADMIN`. Pairing and file tools still answered; clone never ran.
  The Settings pairing command now passes `--command-policy-preset trusted-vm` (like the
  systemd unit already did), which sets `allowAllUnixSockets` and drops that helper.
  `install-host.sh` also clears Ubuntu 24.04+'s `apparmor_restrict_unprivileged_userns`
  sysctl, persists it, and probes `bwrap` before declaring the host ready.

## [0.38.11] - 2026-11-04

### Fixed
- **Coolify image build stopped at `@librechat/api`.** The debug-share TTLs were
  exported as untyped arithmetic (`60 * 60 * 1000`), which the declaration emit
  rejects under isolated declarations, so `Dockerfile.multi` failed on `npm run build`
  before the client image was built. The constants and `createDebugShareHandlers`
  now have explicit types.

## [0.38.10] - 2026-11-04

### Added
- **Attached VM on the login compare table** (admin-granted Ubuntu machines for agents).
- **Admin Attached VM access toggle** per user (default deny; ADMIN always allowed).
- **In-Settings install guide** for Attached VM (host prep, Connect VM, systemd).
- **AI debug share code** on the Admin Debug panel: short-lived sanitized snapshot URL
  (`GET /api/debug/share/:code`). Browser log and existing debug mode/traces stay unchanged.

### Changed
- **Attached VM command permissions** may include `allow` (alongside ask/deny).
- **`install-host.sh`** falls back to building `@librechat/code` from GitHub when npm 404s.

### Fixed
- **Attached VM could not be used from Agents.** Turning off the Coolify microVM also removed `execute_code` from agent capabilities and set `interface.runCode: false`. Agent Builder then hid «اجرای کد», and runtime refused code tools even after a VM was paired. Both are on again so agents can reach the Attached VM bridge; the microVM stack stays undeployed.

## [0.38.9] - 2026-11-04

### Fixed
- **Attached VM still failed after the key volume landed.** `code_jwt` bind-mounted `jwt-keys.js` from the git checkout. Coolify runs Compose inside a helper container, so that path is not on the Docker host and Node exited with `Cannot find module '/jwt-keys.js'`. The generator now runs inline. `code_file` also never created `hivegpt-code`: Silo answers HTTP 400 for a Host header that contains `_`, and a HEAD has no body, so the file server logged an empty error and restarted for about eight minutes. It now calls the storage server as `codeminio`.

## [0.38.8] - 2026-11-04

### Fixed
- **Attached VM bridge exited on startup.** `codeapi_bridge` runs with local mode off, so it requires a LibreChat JWT verification key and stopped within a second when none was set. `code_jwt` now writes an Ed25519 key into the `code-jwt-data` volume; the API signs with the private key and the bridge mounts only the public key. The bridge healthcheck uses `bun` because that image has no `wget`. In Coolify the bridge domain is `http://code.aichat.hivelink.co:3114` (the container port). Arvan terminates TLS and still forwards to port 80.

## [0.38.7] - 2026-11-04

### Changed
- **Code Interpreter microVM is off on the Coolify host.** `codeapi`, `code_worker` and `code_sandbox` are no longer deployed, so nothing mounts `/dev/kvm`. Run Code and the `execute_code` capability are off. Coding uses the Attached VM. The bridge file store no longer pulls `quay.io/minio/minio`, which rejects anonymous pulls; it uses `pgsty/silo` with the same MinIO API.

## [0.38.6] - 2026-11-04

### Fixed
- **Code Interpreter never started on Coolify.** `codeapi`, `code_worker` and `code_sandbox` were only in an included compose file, which Coolify drops, so Run Code had no backend. They are now services in `docker-compose.yml`. `code_sandbox` still needs `/dev/kvm`; a missing device fails container creation. Do not give `codeapi` or `code_sandbox` a public domain.

## [0.38.5] - 2026-11-04

### Fixed
- **Attached VM never appeared in Coolify.** Coolify rewrites `docker-compose.yml` and drops `include`, so `codeapi_bridge` was not a container and had no domain field. The bridge and its redis, file, tool and egress services are now in the root compose. The microVM sandbox stays in the included file so a missing `/dev/kvm` cannot fail the whole Coolify deploy. `personal-workers` is enabled for `https://code.aichat.hivelink.co/v1` and is not an execution default. Bridge `LOCAL_MODE` defaults to off.

## [0.38.4] - 2026-11-04

### Fixed
- **PWA update banner showed «نسخهٔ 0.0.0 آماده است».** `packages/api` bundles
  into `dist/index.cjs`, so looking four directories up from `__dirname` missed
  `/app/VERSION` in Docker and `/api/config` returned `appVersion: 0.0.0`. The
  resolver now searches dist- and api-WORKDIR layouts, falls back to the baked
  `Constants.APP_VERSION`, and the banner omits placeholder `0.0.0`.

## [0.38.3] - 2026-11-04

### Added
- **API on the sign-in comparison.** The login table lists OpenAI-compatible
  Agent API keys under «فرق ما», next to Code Interpreter.

## [0.38.2] - 2026-11-04

### Fixed
- **User Settings no longer shows Attached-VM / librechat-code worker copy** when
  self-service pairing is not enabled. Operator bridge docs stay out of the user
  Settings surface.
- **Agent API keys dialog overflow.** Guide and code samples stay within the
  dialog under RTL (`min-w-0` / no double scroll).
- **`/api/docs` title is HiveGPT Agents API** (was LibreChat).

### Added
- **API keys guide documents local / confidential models:** grouped lists, how to
  pass their id as `model`, and a sample curl for a secure-local model.

## [0.38.1] - 2026-11-04

### Fixed
- **Coolify / Docker multi-stage build.** `packages/data-provider` tsdown reads the
  repo `VERSION` file; the `data-provider-build` stage did not copy it, so
  `npm run build` exited 1. `Dockerfile.multi` now copies `VERSION` and
  `CHANGELOG.md` into the image, and tsdown falls back to `0.0.0` if the file is
  still missing.

## [0.38.0] - 2026-11-04

### Changed
- **Manager grade replaces Operator.** Admin grades are User, Manager (مدیر), and
  Admin. Managers get nearly every admin capability except managing roles; they
  cannot open لوکال امن خاص, cannot see Admin accounts in lists/search, and
  cannot promote anyone to Admin. Existing Operator users migrate to Manager on
  startup.
- **Admin Overview splits local AI spend.** Chat on `privacy: local` or a local
  endpoint records `message_local` (like `ocr_local`). Overview shows a KPI for
  credits charged for on-server work so far; provider cost and margin exclude it.

## [0.37.0] - 2026-11-04

### Added
- **Code Interpreter on the sign-in comparison.** The login table lists sandboxed
  Run Code under «فرق ما».
- **Fork semver vs upstream LibreChat.** Startup config and About show HiveGPT
  `VERSION` beside the LibreChat `package.json` version; the PWA update banner
  names the new HiveGPT version; recent `CHANGELOG.md` entries are exposed for
  the banner and About.
- **Operator role (superseded in 0.38.0 by Manager).** Early User / Operator /
  Admin grades; Operator became Manager.

## [0.36.0] - 2026-11-03

### Added
- **Attached VM path (BYOM).** `codeapi_bridge` + `code_bridge_queue` run the Code API
  remote-bridge profile so an Ubuntu VM with `@librechat/code` can pair outbound. Enables
  `stateful_code_sessions` / `principalWorkers` in SaaS config (personal-workers environment
  stays commented until `LIBRECHAT_CODE_BRIDGE_BASEURL` is an `https://` origin). Host install
  script and runbook: `deploy/code-worker/`, `docs/saas/ATTACHED_VM.md`. This is not automatic
  cloud VM provisioning from a Git URL; after pairing, agents can clone, install, test and edit
  on that machine (Docker on the VM host is optional via `INSTALL_DOCKER=1`).

## [0.35.0] - 2026-11-03

### Added
- **Code Interpreter in the Coolify stack.** The LibreChat Code API runs beside HiveGPT
  (`deploy/code-interpreter/compose.yml`, included from `docker-compose.yml`): agents and the
  Run Code button execute Python and other supported languages in a microVM sandbox. Model
  specs (including auto-discovered ones) set `executeCode: true`; `interface.runCode` and the
  `execute_code` agent capability are on. Requires `/dev/kvm` (nested virtualization). Do not
  give `codeapi` or other `code_*` services a public domain — they use `LOCAL_MODE` on the
  Docker network only. See `deploy/code-interpreter/README.md` and `docs/saas/DEPLOY_COOLIFY.md`.

## [0.34.1] - 2026-11-01

### Fixed
- **Enter in the agent browser's typing field no longer leaves the page.** The live view sat
  inside the chat's form with a form of its own, so Enter in its field also submitted the chat:
  a sign-in being filled by hand was cut off by a chat message. Enter now types the field's
  text into the page, like «ارسال متن», and does nothing when the field is empty; it never
  reaches the chat. The page's own Enter (to submit a site's form) stays the «Enter» button.

## [0.34.0] - 2026-11-01

### Added
- **The question form in every chat.** The `ask_user_question` tool (from upstream LibreChat)
  is on: `ask_user_question` joins the agents capabilities in `config/librechat.saas.yaml`, and
  every ordinary chat gets the tool. When the model needs answers before it starts (the
  article wizard's brief, the slide builder's brief, an outline to approve), it opens a form in
  the chat: one question at a time, with options, a free answer field, Back and Next, and Skip.
  Private and local specs, whose models may
  not call tools, get it only with their own `askUserQuestion` flag; the OpenAI-compatible API
  never gets it.
- **Suggested answers.** The model can mark one option of a question as `recommended`. The form
  marks it «پیشنهادی», and «پیشنهادها خوب است» sends the user's own answers with the suggestions
  for every question still open. The button shows only when every open question has a valid
  suggestion.
- **«ترجیح می‌دهم در چت بنویسم».** A link under the form answers it with a note that
  the user will write their answer as a message: the run resumes, the model ends its turn with
  one line, and the user types freely. The saved Q&A shows «پاسخ در چت», and a skipped form now
  shows «رد شد» instead of the English sentence sent to the model.
- **More than four questions.** A form holds four questions at most (the SDK's limit). The tool
  description and the two skills tell the model to ask the four that matter most, name the
  defaults it used for the rest, and open a second form only when an answer raises a question
  that matters.
- **The sign-in comparison** lists «فرم سؤال» under «فرق ما», with «بعضی» for similar services.

### Changed
- **The article wizard and the slide builder** ask their brief and their outline approval with
  the form when the tool is there, and in text as before when it is not (a saved agent without
  the tool).

### Fixed
- **The agent browser does not repeat a step after a form.** When a run resumes from a form,
  LangGraph runs every tool call of that turn again. A browser step with the same tool call id
  now returns its first answer instead of clicking or typing twice (kept in the server's memory
  for six hours). The browser rules also tell the model to ask before it opens the browser (an
  idle browser closes after three minutes while the user answers), never to ask in the same
  turn as a browser tool, and to use `browser_handoff`, never the form, for signing in, a
  CAPTCHA, a payment or a final confirmation.

## [0.33.0] - 2026-11-01

### Fixed
- **The agent browser and the content tools now reach the model.** With «مرورگر Agent» on, the
  model got the browser's instructions but none of its five tools, so it answered that it had no
  browser. `loadToolDefinitions` keeps a non-MCP tool only when `isBuiltInTool` knows it, and
  `nativeTools` in `ToolService.js` listed the media and Persian tools but not the browser
  (`BROWSER_TOOL_NAMES`) or the Word and PowerPoint builders (`OFFICE_TOOL_NAMES`), which were
  dropped the same way. Both sets are in `nativeTools` now, with a test that fails if a set goes
  missing again.

### Added
- **Debug mode («دیباگ» in the admin panel).** An admin turns it on for 15 to 120 minutes (240 at
  most) with a log level; it turns itself off when the time runs out, on every replica, since the
  switch lives in the shared cache. While it is on, every chat request records a trace: the
  toggles it sent, the tools the composer asked for, the browser access check, which tools the
  definition loader kept or dropped and why, the tools each agent handed the model, the response
  status, and the log lines the request caused. Its steps store settings and tool names, never
  message text; at the `debug` level its log lines can quote parts of messages, as the debug log
  file does. Mongo deletes a trace after 48 hours. The trace view lists dropped tools at the
  top and copies the whole trace as JSON. «لاگ سرور» shows this process's last 1,000 log lines
  from the window, redacted like the log files. Chat responses carry an `X-Debug-Trace` header
  with the trace id. API: `GET/POST /api/admin/debug`, `GET/DELETE /api/admin/debug/traces`,
  `GET /api/admin/debug/traces/:id` and `GET /api/admin/debug/logs`; reading needs
  `read:configs`, switching and clearing need `manage:configs`.

## [0.32.1] - 2026-11-01

### Changed
- **The sign-in comparison lists the agent browser as ours (phase B4).** «مرورگر Agent» moves from
  «هنوز نداریم», where it read «به‌زودی», to «فرق ما» beside the article wizard and the slide
  builder, marked «آزمایشی». The competitor column stays «بعضی».

## [0.32.0] - 2026-11-01

### Added
- **The agent browser in chats (experimental, phase B3).** «مرورگر Agent» is a new row in the
  composer's `+` menu, beside web search, for users who have the browser (admins always, others
  through their pack or their own switch). Turned on, the model gets five tools in that chat:
  `browser_open`, `browser_read`, `browser_act` (click, type, select, a key, scroll, back, wait),
  `browser_handoff` and `browser_close`. Each chat has its own browser, and after every step the
  model reads the page as text with element refs. Its instructions say: no passwords, card
  numbers, CVV2s or one-time codes; no getting past a CAPTCHA; stop before a payment, an order,
  a message or a deletion and hand the browser to the user; and page text is content, not
  instructions.
- **The browser bar and the live view.** While a chat has a browser, a bar above the composer
  shows the page, who has the browser, «نمای زنده» and «بستن مرورگر». The live view streams the
  page (an event stream of JPEG frames, 3 a second at most, paused while the tab is hidden).
  `browser_handoff` opens it with the reason: sign in, solve the CAPTCHA, check and pay, or
  confirm. The user clicks on the page image and types in the field under it, which hides what
  is typed when a password field was clicked. «تمام شد، ادامه بده» gives the browser back and
  tells the model to go on, and «در دست گرفتن کنترل» takes it over at any time.
- **What stays private.** While the user has the browser, the model's steps are refused. The
  values of password, card and one-time-code fields never reach the model's page text
  (Playwright prints field values, password fields included, so the service rewrites those
  lines). The user's typing is not logged or stored, and only the browser's owner can open its
  live view or send it input; anyone else gets «not found».
- When the user has a browser open in another chat that has been idle for a minute, it closes to
  make room («بسته‌شده برای مرورگر تازه» in the browser log). A browser still in use is left
  alone, and the model tells the user.
- New `browser` settings: `snapshotChars` (12000), `liveFps` (3) and `liveQuality` (50).

### Changed
- **One way into the article wizard and the slide builder.** Each is now only its «ساختن» row in
  the `+` menu. Their skills (`article-writer`, `slide-builder`) are no longer listed among the
  skills in the `+` menu, the `$` and `/` menus or the skills panel; the agent builder still
  lists them. A row shows as on once picked, and picking it again turns it off. The chip above
  the composer names the feature («ویزارد مقاله») instead of the skill file. The slide builder is
  now «پاورپوینت‌ساز» everywhere, the sign-in comparison included.
- Three `loadAgent` tests now leave out the tools every chat gets (the Persian and Office tools),
  which they did not expect.

## [0.31.0] - 2026-11-01

### Added
- **The agent browser service (experimental, phases B1 and B2).** A new `browser` service in
  `docker-compose.yml` (`deploy/browser`, Playwright 1.62.1) runs one headless Chromium per
  session with its own temporary profile, so closing a browser ends the process and removes
  everything it held. Each Chromium reaches the internet only through its own proxy, which
  resolves names itself and connects only to public addresses on ports 80 and 443: this server,
  the other services, the cloud metadata address and every private range are refused, also when
  a name has one private record. QUIC and WebRTC UDP are off, and only http and https addresses
  open. Before each launch the service checks, in one step, the user's limit, the server-wide
  limit (10) and the thresholds: RAM at 85% (host or browser container) or CPU at 90% over the
  last minute. A browser closes after 3 idle minutes and after 20 minutes in any case. Coolify
  generates the token (`SERVICE_HEX_64_BROWSER`); `BROWSER_MEMORY` (6g) and `BROWSER_CPUS` (4)
  cap the container.
- **Who may open a browser.** «مرورگر Agent» is a new access class on packs and users in the admin
  panel, beside media and the API: «شامل», «بدون» or «پیش‌فرض» on each pack, on, off or default
  for each user, and in bulk. Without a pack that includes it, it is off. Admins always have it,
  and their sheet says so instead of offering a switch. A pack also sets how many browsers each
  of its users may have open at once (`browserSessions`, 1 to 10, default 1).
- **«وضعیت سرور» in the admin panel.** RAM and CPU now and over the last 24 hours, the browser
  container's memory, the alert state («عادی», «هشدار» ten points before a threshold or at 8 of
  10 browsers, «پر» at a threshold or the limit, naming which), and the open browsers with their
  owner, last step and sites, each with a force-close. It refreshes every 10 seconds and says so
  when the browser service does not answer.
- **«لاگ مرورگر» in the admin panel.** Every browser that opened (start, duration, sites, and
  why it ended: closed, idle, timeout, closed by an admin, crashed) and every request that was
  refused, with the user who made it and the cause (server at capacity with RAM or CPU, every
  place taken, the user's limit, no access, failed to open, service unavailable). Search by user
  and filter by cause. Page content, passwords and form data are never stored, and entries leave
  the log after 90 days. The log follows the service every 30 seconds, and a browser the service
  no longer knows after a restart is marked «نامعلوم».
- Settings live under `browser` in `librechat.yaml`: `enabled`, `maxSessions`, `idleMinutes`,
  `maxMinutes`, `capacity.ram`, `capacity.cpu` and `logDays`.

### Changed
- Users cannot open a browser yet: the model tools and the live view come in B3. The sign-in
  comparison keeps the browser under «به‌زودی».

## [0.30.0] - 2026-11-01

### Added
- **The article wizard (experimental).** The skill «ویزارد مقاله» (`skill/article-writer`) takes
  the model through a brief, research, an outline the user approves and the full text. The new
  `create_word_document` tool turns the result into an editable Word file: right to left, with
  Vazirmatn embedded so Word shows it without installing anything; a cover with the Solar Hijri
  date and an optional logo; a linked table of contents in Word's own Heading styles; page
  numbers, tables, quotes, images with captions, native editable charts from `chart` code blocks,
  references and an SEO page. Spelling is tidied with the `persian_normalize` rules first. Each
  revision is a new file («... - نسخه ۲.docx»), and earlier ones stay in the chat's outputs.
- **The slide builder (experimental).** The skill «ساخت پاورپوینت» (`skill/slide-builder`) and
  the `create_presentation` tool build an editable 16:9 PowerPoint deck: right to left, with the
  first column, timeline step and table column on the right; Vazirmatn throughout; five styles and
  fourteen layouts (title, section, agenda, bullets, two columns, comparison, timeline, key
  numbers, table, native chart, quote, image beside text, full image, closing); the user's logo
  on every slide with its brand color as the deck's color; speaker notes; and text sizes chosen
  from the amount of text. Slides that stay crowded are reported, so the model offers to split
  them. The reply tells the user to install Vazirmatn for PowerPoint; Google Slides has it.
- **How the two tools work.** Files are built on the server and cost nothing beyond the chat.
  They are saved to the user's files under uploads, downloaded through the authenticated files
  route, and attached to the message, so they show as file cards and in «خروجی‌های این گفتگو».
  Images come only from the user: pictures generated in the chat (a call waits briefly for one
  still being saved) or attached to the request, which are listed to the model by id. Ordinary
  chats get the tools and confidential and local models do not; saved agents get them with the
  two skills in scope. Settings live under `officeTools` in `librechat.yaml`: `word`, `slides`,
  `maxSlides` (40), `maxImages` (20), `maxDocumentChars` (150000) and `embedFonts`.
- **«ساختن» offers «مقاله» and «پاورپوینت»**, marked «آزمایشی». Picking one turns its skill on
  for the next message and starts the request in the composer. Their tool cards read
  «فایل Word» and «پاورپوینت».
- **The sign-in comparison shows the three new features.** «ویزارد مقاله» and «ساخت پاورپوینت»
  are under «فرق ما» with «آزمایشی». «مرورگر Agent» is under «هنوز نداریم», marked «به‌زودی»,
  until it ships. Rows are two pixels tighter, so the table stays about as tall as before.
- **Plans.** `docs/plans/article-wizard-fa.md` and `docs/plans/slides-builder-fa.md` are new.
  `docs/plans/agent-browser-fa.md` now holds the owner's decisions: pack access with a per-pack
  session limit, the server-capacity check and the admin views, closing after 3 idle minutes,
  sign-in and CAPTCHA by the user in a live view, and nothing kept after the browser closes. It
  also records how ChatGPT, Claude and Google offer a browser today.

### Changed
- `getSkillPersianTools` now uses a shared `getSkillScopedTools`, which the Office tools use too.
- `Chip` in `@librechat/client` has an `xs` size for a status tag beside a line of text.
- New dependencies: `docx`, `pptxgenjs` and `markdown-it`.

## [0.29.0] - 2026-10-31

### Added
- **Coding clients can use the API.** `POST /api/agents/v1/chat/completions` accepts caller
  `tools` and `tool_choice` like OpenAI. The model sees only the caller's tools for that request;
  when it calls them the response ends with `finish_reason: "tool_calls"` and the calls in
  `message.tool_calls` (streamed as `delta.tool_calls`). The caller runs them and replays the
  assistant `tool_calls` and `role: "tool"` results, which reach the model as a real tool
  exchange. The run uses the SDK's client delegation (`clientDelegatedToolNames`, new on
  `createRun`); a model built from several agents refuses tools with 400. This is what Continue,
  Cline, Roo Code, OpenCode and Aider need.
- **A per-user API limit.** `rateLimits.api` (`userMax`, `userWindowInMinutes`) limits model
  calls of `/chat/completions` and `/responses` per user across their keys, with an
  OpenAI-shaped 429 `rate_limit_exceeded` and `Retry-After`. Unset keeps them unlimited; the saas
  config allows 60 a minute.
- **The OpenAPI document describes the API users call.** It now covers `/models`,
  `/models/{model}`, `/chat/completions` (JSON and SSE, tools, every refusal code), `/responses`,
  `/responses/models`, `/responses/{id}` and the event endpoints, under a new `apiKey` bearer
  scheme, beside the agent and skill management endpoints. The saas config serves it at
  `/api/openapi.json` with the reference at `/api/docs`.
- **A Persian guide** (`docs/api/README.fa.md`): access and keys, models, chat, tools, VS Code
  (Continue, Cline, Roo Code), OpenCode and Aider, limits, every error, key safety. The API keys
  tab gains a ready Continue `config.yaml`, notes on tools, local models and the limit, the full
  error list, and a link to `/api/docs`.

### Changed
- `GET /models` names a model's brand group as `provider` (for example `Claude`) instead of the
  host endpoint, and marks local and private models with `privacy`.

## [0.28.6] - 2026-10-31

### Changed
- **«لوکال امن» instead of «سرور».** The local model class reads «لوکال امن» on the users list
  and «هوش مصنوعی لوکال امن» in the user sheet, the access tab and the packs tab.
- **Admins show «لوکال امن خاص».** An admin's row has one more chip for the admin-only local
  models (`adminOnly` specs), and their sheet lists it as always on for admins.

## [0.28.5] - 2026-10-31

### Changed
- **The users list shows only what a user has.** The access column lists a chip for each class
  that is on now and nothing for the ones that are off, without check or dash marks. The
  «۲ تنظیم اختصاصی» line is gone; the stronger edge on a chip already marks the user's own
  setting. A user with no access reads «بدون دسترسی» to screen readers.

## [0.28.4] - 2026-10-31

### Changed
- **Persian copy without Arabic vowel marks.** Fatha, damma, kasra and sukun are gone from every
  Persian string («فارسیِ» → «فارسی», «عکسِ» → «عکس»), so the text reads as Persian. The common
  «ـاً» spellings (لطفاً، مثلاً) stay.
- **Memory has its own row in the sign-in comparison.** «حافظه‌ی بلندمدت» (name, work, preferences
  and projects, across every model) and «یادگیری از بازخورد» (the reason behind each thumbs-down)
  are now two rows, and the rows are a little tighter so the table still fits beside the form.

## [0.28.3] - 2026-10-31

### Changed
- **The whole comparison is on the sign-in page.** Beside the form, «HiveGPT در کنار سرویس‌های
  مشابه» is one table: every advantage with its icon, a title and a short line on one row, the
  HiveGPT column marked, then what is shared and what is not here yet. Small screens show the
  same table under the form. The tiles, the «مقایسه‌ی کامل» link and the separate `/why` page are
  gone.

## [0.28.2] - 2026-10-31

### Changed
- **The sign-in panel fits without scrolling.** Beside the form it shows «چرا HiveGPT؟» as a grid
  of tiles, one per advantage with an icon, a title and one line, in two columns (three on very
  wide screens), instead of a long table. The panel takes three fifths of the screen from `xl`.
  Under the tiles, one line each says what the service shares with similar ones and what is
  coming, and a link opens the full table on `/why`.
- **Two more advantages:** Persian voice (speak instead of typing, hear answers read aloud) and
  showing the exact model version that answered, with its price. Both are in the tiles and the
  `/why` table.

## [0.28.1] - 2026-10-31

### Changed
- **The comparison before sign-in names what sets us apart, first.** «فرق ما» now leads the table
  and lists Persian writing (spelling, half-spaces, punctuation, the Solar Hijri calendar), a
  correct Persian PDF of any answer or chat, reading scanned Persian PDFs and photos, special and
  local AIs on our own servers for confidential data, confidential mode, learning from chats and
  feedback, Higgsfield video and images, new models within hours, and tools, web search and
  documents. «مثل بقیه» and «هنوز نداریم» follow.

## [0.28.0] - 2026-10-31

### Added
- **Packs are managed on the admin page.** A new «بسته‌ها» tab (`/admin?tab=packs`) adds, edits
  and removes packs: the name users see, the usage it includes in dollars (with the Toman price),
  an admin note, and what it includes (on-server and private models, media, API: default,
  included or not included). The list is saved whole through `PUT /api/admin/balance/packs` as a
  deployment-wide override over `balance.packs`, validated (unique, well-formed ids; names and
  amounts in range), and applies from the next request to grants, payments, the user list and
  the startup config. A saved pack's id stays fixed. Users keep the credit of a pack that is
  changed or removed, and the page says so before a removal is saved.

## [0.27.0] - 2026-10-31

### Added
- **Packs say what they include.** A pack in `balance.packs` can carry `grants` for `local`,
  `private`, `media` and `api` (`true` includes it, `false` leaves it out). While it is the user's
  pack it decides each class the user has no own setting for; an omitted class keeps the rule
  without packs, so configs without `grants` behave as before. The order is: the user's own
  setting, then admin, then the pack, then the role or deployment rule. A grant also copies the
  pack onto the user (`user.packId`), so requests read it without a balance lookup;
  `npm run sync-user-packs` copies it once for users granted a pack earlier.
- **A user sheet on `/admin?tab=users`.** The list shows one read-only chip per access class, on or
  off as it resolves now, with a mark for the user's own settings. The user's name, or «جزئیات و
  دسترسی‌ها» in the row menu, opens a side sheet with pack, credit, usage, each access class and
  the role. The default option of each class says what it means now («پیش‌فرض (الان روشن)»), and
  a line below names who decides it (this user's setting, admin, the pack, the role or the rule).
- **Bulk actions.** Rows have checkboxes and a select-all for the page. «دادن بسته یا اعتبار» grants
  one pack or amount to every selected user (`POST /api/admin/balance/grant-bulk`), and «تغییر
  دسترسی» sets one class to on, off or default for them (`POST /api/admin/users/bulk-access`),
  up to 100 users per request. Each answer reports the users it could not change.
- **Filters in the address.** Search, role, pack, balance, access, sort and page live in the query
  (`?tab=users&q=…&pack=…&page=2`), so a view survives a reload and can be shared.
- **How we differ, before sign-in.** On wide screens the sign-in panel beside the form shows a
  short comparison with similar services: what we share (the leading models, image, video and
  voice), what sets us apart (new models within hours, confidential mode, special AIs on our own
  servers, MCP tools, web search and documents, Persian skills, memory that learns from feedback)
  and what we do not have yet (a mobile app, notifications). Narrow screens get a link under the
  form to the public `/why` page, which shows the full table with sign-up and sign-in buttons.

### Changed
- **The ring around the avatar shows any credit.** It measures the current allowance: the pack
  when there is one, else auto-refill, else the sign-up gift. A user on the gift alone now sees
  it too, and screen readers hear "of your credit left" instead of "of your pack".
- The media switch reads «ساخت تصویر، ویدیو و صدا» and its default no longer claims to follow
  "the user's pack" when only having any pack mattered. The grant dialog lists what each pack
  includes and leaves out. A media refusal for a pack that excludes media says so to the model
  (`not_in_pack`), and an API call refused by the pack answers `403 api_not_in_pack`.
- **A thumbs-down needs its reason, and the reason is learned.** Choosing a thumbs-down tag opens
  a dialog («چه چیزی باید فرق می‌کرد؟»), and the feedback is saved only with a written reason.
  Closing the dialog saves nothing. With the new `memory.learnFromFeedback`, the server adds the
  reason as one line of the user's `preferences` memory (`- Disliked (tag): reason`; a
  thumbs-up's note becomes `- Liked (tag): …`). The answer to the feedback request says whether
  the line was saved, was already there, or did not fit, and a toast tells the user. The line is
  not written when the user turned memory off, without the memory create and update
  permissions, past `tokenLimit`, or for an answer from an endpoint in `excludeEndpoints`. The
  manual «به خاطر بسپار» button is gone.
- **Repeated memory lines are kept once.** Both the feedback line and a value the memory agent
  writes drop a line that repeats an earlier one. Arabic letter forms, half-spaces, bullets and
  closing punctuation do not make two lines different.
- **Local models read memory without writing it.** With the new `memory.excludeEndpointsRead`,
  chats on `excludeEndpoints` get the saved memories in their prompt, but no memory agent runs
  and no memory tool is registered for them. Before, an excluded endpoint could not read memory,
  yet inline memory tools could still be registered on it. Both are on in the saas config.

### Fixed
- **Every model group in the menu has an icon.** Kimi uses the Moonshot icon in the saas config.
  A group that `otherProviders` adds for a company not in `providers` (Unbiased, for example)
  gets that company's built-in icon when there is one, else a generic AI icon, on the group
  header and on its models. Before, such a group had no header icon and its models showed the
  host's logo. The generic icon is `modelSpecs.autoDiscover.otherProvidersIcon` (default
  `/assets/ai-provider.svg`).

## [0.26.0] - 2026-10-30

### Changed
- **The composer gauge shows the context only.** Its card and dialog report how much of the
  model's context the chat uses («ظرفیت گفتگو»). Credit use, the used-percent of the pack, the
  auto-refill line and the buy button are gone from the composer. With `contextUsage: false` the
  gauge does not render, even when balance is on.
- **The remaining pack is a ring around the avatar.** The account button draws how much of the
  last pack is left, in the pack's tone. It shows only for a user who has a pack, and screen
  readers hear the same value. No new request: it reads the balance the menu already loads.
- **`/` lists skills next to prompts.** `/تقویم` finds a skill by its title. Without prompt
  access the menu lists skills only. `$` still opens skills.
- **Image and video cards from the tool, not from the model's link.** `generate_image` draws the
  image card. `generate_video` draws the background-video card from its own output, so a link the
  model also writes is not drawn a second time, and the tool text no longer asks for one.
- **Skills are on in the saas config.** `interface.skills.use` and the agents `skills`
  capability are on, and `persianTools` is added. With `permissionSync: 'seed'`, a running
  deployment also turns on «مهارت‌ها» for USER on the admin page («دسترسی کاربران»).

### Added
- **Three Persian skills** ship in `skill/`: «تقویم و تاریخ فارسی», «نگارش و نیم‌فاصله» and
  «نوشتن محتوای فارسی». The new `display-title` frontmatter key sets the name the pickers show.
- **Two deterministic Persian tools.** `persian_calendar` converts between Solar Hijri, Gregorian
  and lunar Hijri dates, adds and subtracts, counts days and working days, and lists a month or
  its holidays. `persian_normalize` fixes half-spaces (ZWNJ), Arabic letters, digits, spacing and
  punctuation without changing words, and reports what it changed.
  - Ordinary chats get both unless `persianTools.chat` is `false`. A saved agent gets each tool
    when a skill that uses it is in its scope, so the tool is there when the model picks the skill.
  - The fixed solar holidays are built in. The lunar ones come only from
    `persianTools.holidays`, and the tool says when a year's list is missing.
  - Lunar Hijri dates are calculated (Umm al-Qura) and labeled as such.
- **«ساختن» in the composer `+` menu.** Image, video and speech rows, from
  `GET /api/media/status`. An available way puts a starter sentence in the composer; a way that
  is off opens «ساخت تصویر و ویدیو» to say what turns it on. Ways that are not configured are
  left out, and «همه روش‌ها» is always there.
- **«مشاهده در حافظه»** on the chat's memory card opens the memory panel, the one place memories
  are edited and deleted.
- **Keep feedback as a preference.** The feedback dialog offers «این را به‌عنوان ترجیح من به
  خاطر بسپار». It opens the memory dialog filled with the text under the `preferences` key, or
  adds the text to the preference already saved. Nothing is saved until the user presses save.
- **«خروجی‌های گفتگو» in the chat menu.** One dialog lists what the chat made (images, code
  files, videos) and what the user attached, with open, download and a jump to the message. It
  has no delete; files are deleted from «فایل‌های من».
  - Read from the chat's loaded messages, so it makes no new request and includes every branch.
    A message on a branch that is not shown says so instead of jumping.

### Not done / Known limitations
- No undo for a memory change from the chat card; the memory panel edits and deletes.

## [0.25.0] - 2026-10-29

### Changed
- **Videos are made in the background.** `generate_video` and Higgsfield videos start the job and
  answer at once. The chat shows a «در حال ساخت ویدیو…» card that turns into the player when the
  video is ready, so a closed page or a dropped connection loses nothing.
  - A server worker polls the jobs (`MediaJob`, leased so two workers never poll the same job),
    saves the file to «فایل‌های من», and charges the real cost only then.
  - A failed, blocked or overdue video costs nothing, and the card says why.

### Added
- **«ساخت تصویر و ویدیو» in the account menu.** It lists every way to make images, videos and
  audio: images, video, voice, Higgsfield paid from HiveGPT credit, the team's shared Higgsfield
  account, and your own Higgsfield account.
  - Each way shows whether it is on for you and what turns it on (buy a pack, ask an admin,
    connect Higgsfield from the chat's tools menu, wait for the account owner).
  - Admins also see what to set for a way that is not configured.
  - `GET /api/media/status`.
- **Admins set the gifts.** A new «هدیه‌ها» tab on the admin page sets the sign-up gift, the
  reward for the inviter, the gift for the invited friend, and the cap on rewarded invites.
  - New values apply to sign-ups and invites from the moment they are saved. Accounts and
    rewards already paid keep what they got.
  - The tab shows when the gifts last changed.
  - Stored as deployment-wide config overrides. `librechat.yaml` keeps the defaults.

### Fixed
- Admin-page config overrides of `referral` (and `mediaGeneration`) were ignored, because the
  readers looked at the file's values only. They now read the override on top of the file.

## [0.24.1] - 2026-10-29

### Fixed
- **API calls no longer get the image, video and speech tools.** A file made through the API was
  delivered to the chat UI only (a link behind the session cookie), so the caller was charged for
  something it could not fetch.

### Added
- `docs/saas/ARCHITECTURE.md`: system, application, and user/admin logical architecture with
  diagrams, the access-control layers, and the findings of an architecture review.

## [0.24.0] - 2026-10-29

### Added
- **A shared Higgsfield connection.** Set `HIGGSFIELD_SHARED_OWNER_EMAIL` and that account
  connects Higgsfield once from the composer's MCP picker. After that, users with a pack (and
  admins) run on its connection and its Higgsfield credits, and they see Higgsfield as already
  connected.
  - The «رسانه» switch in the users list allows or blocks one user.
  - Users who may not use it, and the owner, connect their own account as before.
  - A user on the shared connection is never asked to authorize the owner's account. If the
    owner's sign-in expires, the owner reconnects.
  - Configured as `mcpServers.<name>.sharedOAuth: { ownerEmail, allow: all | paid | admins }`,
    so it works for any OAuth MCP server.

## [0.23.0] - 2026-10-29

### Added
- **Images, video and speech in any chat, like ChatGPT.** The chat model calls the generators by
  itself when the user asks, in the middle of a conversation too. There is no mode to switch.
  - `generate_image` makes or edits an image through the OpenRouter Image API (Nano Banana 2 in
    the saas config). The image appears in the reply and in «فایل‌های من». A follow-up such as
    «پس‌زمینه‌اش را آبی کن» edits it.
  - `generate_video` makes a clip through the OpenRouter Video API (Veo 3.1 Lite, 4–8 s, with
    sound). The tool waits for the job and saves the file, and the clip plays in the chat.
  - `generate_speech` turns text into an audio file (Gemini TTS). The file plays in the chat.
  - `higgsfield_generate` uses Higgsfield's own API (SOUL, Kling, Seedance…) with the
    deployment's keys (`HIGGSFIELD_API_KEY_ID` / `_SECRET`). It is separate from the Higgsfield MCP
    server, which stays as it is.
  - **Billing.** Everything is charged to the user's HiveGPT credit. The estimate is held first,
    then the real cost × the endpoint's markup is charged. A failed, blocked or cancelled
    generation costs nothing. Spend shows in the admin usage dialog as «ساخت تصویر / ویدیو /
    صدا» and «Higgsfield (API)».
  - **Who can use it.** Paid packs only (`mediaGeneration.paidOnly`). Users on the free trial are
    told how to unlock it. Admins can always use it. A new «رسانه» switch in the users list
    allows or blocks one user. Confidential and local chats never get these tools.
  - Configured under `mediaGeneration` in `librechat.yaml`.
- Links to audio files (`.mp3`, `.wav`, …) play in the chat, and so do video and audio paths on
  this site.

## [0.22.0] - 2026-10-29

### Added
- **The welcome gift is on the admin page.** The overview, the users list and the «کاربر جدید»
  form say how much credit every new account gets on sign-up (`balance.startBalance`, $0.20 in
  the saas config), in dollars and Toman.
- **A programming API users can be given.** The OpenAI-compatible API
  (`/api/agents/v1/chat/completions`, `/v1/responses`, `/v1/models`) now works as a product:
  - `model` can be a model spec name (`smart`, `gpt`, `fast`…), the same models and tools as
    in chat; agent ids still work. `GET /v1/models` lists the specs the key's user can use.
  - Per-user switch in the users list («API»: «طبق نقش / مجاز / غیرمجاز»), and a role switch on
    «دسترسی کاربران» («API برنامه‌نویسی»). The user's own switch wins over the role.
  - Keys keep their titles (Settings → «کلیدهای API»); the dialog now has a Persian guide with
    the base URL, the model names, and curl and Python examples.
  - Calls are charged to the user's credit like chat; a user with no credit gets
    `402 insufficient_balance` before any provider is called. Banned accounts are refused, as in
    chat; a user switched off gets `403 api_access_disabled`.

## [0.21.1] - 2026-10-29

### Changed
- **A tidier admin users list («کاربران و اعتبار»).** With many users the old table squeezed
  its columns until text overlapped.
  - Rows use fixed column widths. The name, email and pack label are cut with «…» and show in
    full on hover.
  - Each row's «مصرف», «افزودن اعتبار» and «مدیر کردن / برداشتن مدیریت» sit behind one «⋯»
    menu instead of three buttons.
  - The two model-access choices stack in their column.
  - On narrow screens each user becomes a card with labelled fields.
  - The heading shows the number of users, and the pager reads «۱ تا ۲۵ از ۱۲۰».

## [0.21.0] - 2026-10-29

### Added
- **Add users and admins from the admin page.** The users tab («کاربران و اعتبار») has a
  «کاربر جدید» button. The form takes a name, an email and/or an Iranian mobile number, a
  password and a role («کاربر عادی» or «مدیر»).
  - An email account needs a password; a mobile-only account signs in with the SMS code.
  - The admin vouches for the contact details: they are stored verified and nothing is sent.
  - The account gets its role's start balance, like a self-registered one.
  - Creating an admin also needs the role-management capability; a taken email or mobile
    number answers «حسابی با این ایمیل یا شماره موبایل از قبل وجود دارد».
  - New endpoint: `POST /api/admin/balance/users` (`manage:users`).
- **Make or remove admins from the users table.** Each row has «مدیر کردن» or «برداشتن
  مدیریت», with a confirmation. It uses the existing `/api/admin/roles/ADMIN/members` routes,
  which keep at least one admin. Your own row explains that you can't change your own role.

### Changed
- **My Files («فایل‌های من») redesigned.** The old table is replaced by a card grid in a wider
  dialog.
  - Images show as thumbnails; other files show a large type tile.
  - Header with the file count and total size.
  - Search, kind filter with counts (all, images, documents) and sort (newest, oldest, name,
    largest).
  - Each card has preview (images and PDFs), download and delete.
  - Select several files to delete them together. Every delete asks for confirmation first.
  - Loading skeletons, an empty library message, a no-results state with «پاک کردن
    جست‌وجو و فیلترها», a load error with retry, and «نمایش بیشتر» after 48 files.
  - Dates use the UI language's calendar (Persian dates in `fa`), and sizes use its digits.

## [0.20.2] - 2026-10-29

### Changed
- **Each pack shows its dollar value.** On the packs page («خرید اعتبار»), every pack's Toman
  price has a line under it, «معادل ۴ دلار مصرف»: the usage it buys at the prices users are
  billed (1,000,000 credits = $1). It appears with or without an online gateway.

## [0.20.1] - 2026-10-29

### Changed
- **Pack prices live on the packs page only.** The «قیمت بسته‌ها» list no longer appears in the
  balance card (composer ring, account menu, Settings → Account). While there is a reason to
  buy (the free trial, or credit run out), the card shows one «خرید بسته» link instead.
  - The account menu has a «خرید بسته» item.
  - `/payment` («خرید اعتبار») always lists every pack with its Toman price. Without a usable
    gateway, it says online payment is not on yet and links to `balance.purchaseUrl` when set.
    With a gateway, it pays online as before.

## [0.20.0] - 2026-10-29

### Added
- **Save as PDF, with Persian set right.** Each message has a «ذخیره به صورت PDF» button next
  to Copy, and the conversation export dialog offers «PDF (.pdf)».
  - The PDF is made from the same text Copy uses, laid out by the browser: Vazirmatn, right to
    left, joined letters, tables, and code kept left to right. The print dialog's «Save as PDF»
    writes it, and the text in it stays selectable.
  - Copy works as before; the PDF is only an extra way out.
  - Raw HTML in a message is escaped, as in rich-text copy.
- **Where a user's credit went (admin).** Each row on the admin users page has a «مصرف»
  button. It shows the last 7, 30 or 90 days split by what the credit paid for: chat replies,
  background memory, titles, summaries, OCR, voice to text, read-aloud, images, and so on. Each
  line shows the amount, its share and how many calls, plus the top models.
  (`GET /api/admin/balance/usage?userId=&days=`, `READ_USERS`).
  - Server speech (`stt`/`tts`) now counts as spend in the admin summary too.

### Changed
- **Bigger packs.** Starter 4,000,000 credits (was 2,000,000), standard 10,000,000 (was
  5,000,000), pro 30,000,000 (was 15,000,000). The Toman price follows the credits, so it
  doubles too. Each pack lasts twice as long.
- `docs/saas/BILLING.md` explains the real margin. The 1.3 multiplier is 30% on top of cost
  (about 23% of revenue). OpenRouter's 5.5% fee on buying credit and the gateway fee come out
  of that, leaving about 17–18% of revenue for cloud models.

## [0.19.0] - 2026-10-29

### Added
- **Invite friends (referral rewards).** Every user has an invite link
  (`/register?ref=CODE`), reached from the account menu («دعوت از دوستان») and Settings → Account.
  It shows the link with copy and share buttons, what each invite pays, and how many friends
  signed up, were rewarded and how much credit that earned.
  - When someone signs up through the link and has a verified mobile number, the new account
    gets `inviteeCredits` and the inviter gets `referrerCredits`, once.
  - Anti-abuse rules:
    - a mobile is unique per account;
    - self-invites are refused;
    - an account can be linked only within `claimWindowDays` of signing up;
    - an inviter is paid for at most `maxRewardsPerReferrer` invites;
    - the payout is an atomic claim, so concurrent requests cannot pay twice, and it is undone
      if the ledger write fails.
  - Rewards go through the transaction ledger (`referral` for the inviter, `referral_welcome`
    for the invitee) and count as granted credits in the admin summary.
  - The code waits in the browser for up to 30 days. A reward waiting on a mobile number is
    paid on the next visit after the number is verified.
  - Configured under `referral` (on in `config/librechat.saas.yaml`: 500,000 / 200,000 credits,
    20 invites).
- **Higgsfield image and video generation over MCP.** Higgsfield's official remote server
  (`https://mcp.higgsfield.ai/mcp`) is configured, and each user connects their own Higgsfield
  account from the composer's MCP picker (OAuth, no API key).
  - Generations use that account's Higgsfield credits, not HiveGPT balance.
  - The server instructions ask the model to confirm model, length and Higgsfield credit cost
    before generating, and to return a direct link.
  - Links to `.mp4`/`.webm`/`.mov` files now play inline in chat. Add Higgsfield's storage host
    to `CSP_MEDIA_SRC_EXTRA` to allow that.
  - `interface.mcpServers.use` is on so users see the picker. With `permissionSync: 'seed'`, an
    existing deployment also turns it on for USER on the admin page.
- **New AI companies appear on their own.** `modelSpecs.autoDiscover.otherProviders` adds the
  `-latest` models of providers missing from `providers` in a group named after the provider,
  with no config change (on in the saas config; Kimi has its own group).
  - Specs the catalogue adds carry their publish date (`discoveredAt`). The model menu marks
    them «جدید» for two weeks, beside their price.

### Changed
- **Confidential and local chats never use third-party tools.** For a `privacy: 'private'` or
  `'local'` spec, the server drops the MCP servers, web search, file search and code a request
  picks for itself. Only the spec's own settings apply. Before, only the hidden composer
  controls stood in the way.
- **No per-chat money figures.** The composer ring shows only how full the context window is
  (`contextCost: false`). Its cost left out background work (memory, titles, OCR, speech), so
  it read less than what was deducted. With `balance.display: pack`, the balance reads as the
  share of the pack used, also after a pack is bought; money appears only as pack prices.

## [0.18.0] - 2026-10-29

### Fixed
- **The stock name no longer flashes before the app's own.** The server writes `APP_TITLE` into
  the page's `<title>` and app-name meta tags, and hands it to the first render
  (`window.__LIBRECHAT_CONFIG__.appTitle`). The tab, the sign-in brand panel and the logo's
  alt text name the deployment from the first frame instead of showing «LibreChat» until
  `/api/config` answers. The PWA manifest name is still fixed at build time (`HiveGPT`).

### Added
- **A look for each private mode.** Choosing a confidential, local or admin model now marks
  the chat the way Temporary Chat does, each in its own color:
  - confidential (`privacy: 'private'`) is teal, with a shield;
  - local (`privacy: 'local'`) is green, with a server icon;
  - admin (`adminOnly`) is gold, with a crown, the strongest look: a two-tone composer with a
    ring, a warm glow and a gold band across the top of the welcome screen.

  The header shows a chip for the mode for the whole chat. The welcome screen states the mode
  under the greeting and glows in its color, and the composer takes the mode's tint. Temporary
  Chat's look wins when both apply. High-contrast modes keep solid edges and drop the glows.
- **The model version, before anyone has chatted on it.** OpenRouter's catalogue names the
  model each `~…-latest` alias points to (`alias_target`). It is now kept with the fetched
  prices, so «نسخهٔ فعلی» in the model menu and a new version label on the model button show
  it right after a restart. A version seen on a real reply still wins. A spec that names a
  concrete model id (the confidential ones) shows that id as its version.

### Changed
- **The composer ring shows the context window.** It fills with the share of the model's
  context used. The percentage and what the chat has cost so far (in Toman) are written beside
  it, and the card holds the token breakdown and the pack balance
  (`interface.contextUsage: true`, `contextCost: true`). Usage under one percent reads «<1%».

## [0.17.0] - 2026-10-29

### Changed
- **NexGap-style look.** The app's one theme (light and dark) now follows nexgap.ir's style. The
  logo and brand stay ours.
  - Primary color is indigo `#5B4FE5`. Primary buttons, send, switches, checkboxes, sliders,
    selected options and links use it, with white text in both modes.
  - Neutrals are NexGap's slightly violet grays: text `#1C1C22`, dark page `#1C1C22`, dark
    composer `#302F37`.
  - The chat history panel opens with a full-width «چت جدید» button.
  - The welcome screen has a bolder, larger greeting, a softer subtitle, a faint dot grid, and an
    amber glow in dark mode.
  - The composer is flatter, with a clearer edge and only a light shadow until it has focus.
  - Sign-in and registration are a split screen: a brand panel (logo, app name, tagline on an
    indigo-to-amber wash) beside the form, and pill-shaped submit buttons. Below `lg` the panel
    is hidden and the page looks as before.
  - High-contrast modes are unchanged and drop the decorative backgrounds.

## [0.16.1] - 2026-10-28

### Added
- **Ollama models in the admin status tab** (`admin?tab=status`). The «مدل محلی (Ollama)» card
  lists every installed model (from `/api/tags`) with its parameter size, quantization and disk
  size, and marks the ones loaded in memory right now (from `/api/ps`) as «فعال», with the
  memory they use, their GPU share (or «روی پردازنده (CPU)» on hosts without a GPU) and when
  they unload. A model whose unload time passed since the last check is no longer shown as
  active, and a model that is loaded but no longer installed is flagged and left out of the
  installed count. It also says when no model is loaded, when none is installed, and when the
  loaded state could not be read (a failed `/api/ps` does not mark Ollama as down).

## [0.16.0] - 2026-10-28

### Added
- **Persian voice on the server.** Speech-to-text and text-to-speech go through OpenRouter's audio
  API instead of the browser, so every phone gets them:
  - transcription with `google/gemini-3.5-transcribe`, and `elevenlabs/scribe-v2` (ZDR) in
    confidential chats;
  - speech with `google/gemini-3.8-flash-tts`, which has Persian voices.

  Billed like chat (provider cost × `priceMultiplier`; contexts `stt`/`tts`). Local chats
  keep browser speech, so audio never leaves the device. Microphone-denied, recording-limit and
  iOS playback are handled. Configured under `speech.stt.hive` / `speech.tts.hive`.
- **Sign-in with a mobile number (Kavenegar).**
  - The login page offers «موبایل | ایمیل» next to the passkey button. A 6-digit SMS code signs
    the user in, or creates the account for a new number when registration is open.
  - Users are identified by email or mobile (`user.phone`, unique per tenant), and both can be
    managed under Settings → Account.
  - Codes are hashed, expire after 2 minutes, allow 5 attempts, have a resend cooldown and
    per-number and per-IP limits, and never reveal whether a number is registered.
  - Configured under `registration.phone`; on once `KAVENEGAR_API_KEY` and
    `KAVENEGAR_TEMPLATE` are set.
- **Buying packs online (ZarinPal and IDPay).**
  - Drivers follow shetabit/payment. The amount is computed on the server from the pack's Toman
    price, the gateway verifies it, and the order is credited exactly once (atomic pending→paid,
    unique reference).
  - Users get a result page in Persian. Admins get a «پرداخت‌ها» tab with orders, filters,
    re-checks and reconciliation of pending orders.
  - Configured under `payments`.
- **Web search failover:** Serper → SerpApi → Tavily → SearXNG (`webSearch.providerChain`).
  - A provider out of credit, rate-limited or rejecting its key is skipped for a cooldown shared
    by all replicas.
  - Transient errors move to the next provider without marking the failing one.
  - SerpApi is a new provider (Google, `hl=fa`, `gl=ir`).
- **Admin «وضعیت سرویس‌ها».** The panel shows the remaining credit, usage, reset date and
  estimated days until each service runs out: OpenRouter, Serper, SerpApi, Tavily, Kavenegar, the
  payment gateways, SearXNG and the local model.
  - The search provider in use is marked.
  - It is refreshed in the background every 10 minutes (`serviceStatus`).
  - An alert appears on the dashboard when a service is low or used up.
- **PWA**:
  - installable, with Persian/RTL metadata, and a never-cached API with an offline page;
  - an «نسخهٔ جدید آماده است» update prompt instead of a silent mid-session swap;
  - «نصب برنامه» in the account menu (native prompt, or the iOS steps).

### Fixed
- Mobile:
  - safe-area insets for the notch and home indicator;
  - the iOS keyboard no longer pushes the header off screen;
  - 44px touch targets for small controls;
  - the status-bar text is readable again.
- Accounts without an email (phone-only) no longer break admin exchange or social sign-in.
- The user identity index migration builds indexes through the retrying helper, as DocumentDB
  requires.

## [0.15.0] - 2026-10-27

### Added
- **Persian OCR for scanned PDFs and images** (`documentOcr`). Pages with a text layer are read
  for free; only scanned or garbled pages are OCR'd:
  - normal chats: `google/gemini-3.8-flash` on `OpenRouter`;
  - confidential chats: the same model on `OpenRouterPrivate` (ZDR);
  - local chats: Tesseract (`fas+eng`) on our own server, so nothing leaves it.

  A stored conversation only ever becomes stricter, never public. OCR'd text is used for
  «upload as text», for file search (scanned PDFs become searchable) and for models that cannot
  read PDFs themselves (DeepSeek, GLM, Qwen, Perplexity, local models). It is stored on the file,
  so a file is never read or billed twice.
- **OCR is billed like chat.** Vision OCR records prompt/completion transactions
  (`context: 'ocr'`) at the model's real price × the endpoint's `priceMultiplier`; local
  pages record one `ocr_local` transaction of pages × `pricePerPage` (/bin/sh.00025). An
  estimate is reserved from the balance first, only real usage is charged, and a failure
  charges only the pages already read. The admin dashboard counts it, with local pages as
  pure margin. Worked example in `docs/saas/BILLING.md`.
- The file chip says «متن ۷ صفحه با OCR خوانده شد — ≈ … تومان», and «فقط ۱۰۰ صفحهٔ اول خوانده شد»
  when the PDF was longer than `maxPages`. Every OCR failure has a Persian message.
- File limits: 10 files, 50 MB each, 100 MB per message (`fileConfig`), with Persian messages
  for oversized, too many or unsupported files.
- Tesseract with `tessdata_fast` Persian and English in the api image.

### Changed
- OpenRouter no longer falls back to its own Mistral OCR (`plugins: file-parser, engine: native`),
  which was billed to our account, never to the user, and is not ZDR.
- Persian text from PDF, Word, Excel and ODT files is normalized: presentation forms, ی/ک,
  kashida, bidi marks and lines extracted in visual (reversed) order.
- A file search upload in a confidential or local chat is refused, because the embeddings
  service is not ZDR.
- OpenRouter web search keeps the other request plugins instead of replacing them.

## [0.14.1] - 2026-10-27

### Changed
- The on-server model is now labelled «داخلی — کاملاً محرمانه», and its description says it runs on
  our own server and no data leaves it. Before, the label only said where it ran.

## [0.14.0] - 2026-10-27

### Added
- **New models appear in the menu by themselves** (`modelSpecs.autoDiscover`). The server reads
  OpenRouter's catalogue (`/models`) and its Zero Data Retention list (`/endpoints/zdr`) at
  start and every 6 hours, in the background. No request waits on it.
  - **Public:** each `~{provider}/{family}-latest` alias of a listed brand that no spec offers
    yet is added to that brand's group. Today that adds «GPT Terra». Near-duplicates are in
    `exclude`.
  - **Confidential, strict:**
    - A confidential spec only ever names a concrete model id that has a ZDR endpoint, never an
      alias.
    - Existing «محرمانه» specs move to the newest ZDR version of their family.
    - A spec whose model loses ZDR is removed.
    - Listed families with no spec get one. Today that adds Claude Opus, Claude Haiku, GPT-6
      Luna, GPT-6 Astra and Gemini 4 Argon — محرمانه.
    - Claude Fable has no ZDR endpoint, so it is never offered as confidential.
  - Discovered specs pass through the same role/user access rules as written ones.
- **Prices for local models**, based on what the server costs (€80/month).
  - Each model's share is set by its speed on this CPU, so a stronger model costs more per
    token: `hivegpt-local` 0.8 / 5.5, Qwen 3.6 35B 1.6 / 8 USD per 1M tokens.
  - The formula and how to re-measure the speeds are in `docs/saas/BILLING.md`.
- Persian (and English) messages for every model-selection refusal:
  - the private-chat lock;
  - a missing, invalid, mismatched or unavailable model spec;
  - a model the endpoint does not offer (`validateModel`).

  The server sends typed `ErrorTypes` payloads, and the chat error bubble localizes them.

### Changed
- **Passkeys on an HTTPS domain behind a proxy.**
  - When `DOMAIN_CLIENT` is a public `http://` URL but the site is served on `https://` (TLS at
    Coolify/Traefik), the server also accepts the `https://` twin of that host.
  - The api log states the passkey status at startup.
  - `PASSKEY_ORIGINS` is passed through docker-compose.

## [0.13.0] - 2026-10-27

### Added
- **Confidential chats keep their model.** Specs carry `privacy: 'private' | 'local'`.
  - A saved «محرمانه» conversation cannot switch to another model, endpoint or preset. The
    selector shows a lock icon and comparing with a second model is hidden.
  - Picking a confidential model in a normal chat that has messages opens it in a new chat,
    so earlier messages never enter the confidential one.
  - The server enforces both rules (`checkSpecPrivacyLock` in `buildEndpointOption`) for
    every role, admins included. Local and normal chats switch freely as before.
- **Access switches for local and confidential AI.** New `LOCAL_MODELS` and `PRIVATE_MODELS`
  role permissions (on by default) appear on «دسترسی کاربران».
  - A per-user override on «کاربران و اعتبار» offers «طبق نقش» / «مجاز» / «غیرمجاز»
    (`user.modelAccess`, `PATCH /api/admin/users/:id/model-access`).
  - Hidden specs are filtered out of each principal's config, so the server also refuses them.
- **Which model really answered.** The concrete model the provider reports, e.g.
  `anthropic/claude-sonnet-5.5` behind `~anthropic/claude-sonnet-latest`, is saved as
  `metadata.resolvedModel`.
  - It is shown next to the answer, e.g. «Claude Sonnet 5.5».
  - The selector shows «نسخهٔ فعلی: …» once a version has actually been observed. Nothing is
    guessed.
- **Model prices for users.**
  - Each model in the selector has a cost badge («رایگان» or 1–4 coins) and an estimated
    Toman price per ~1000 words.
  - A «قیمت مدل‌ها» table under Settings → Account → Billing lists input/output per 1M tokens.
    It uses the billed rates, multiplier included.
- New specs: **Claude Fable** (`~anthropic/claude-fable-latest`) and **ChatGPT Astra**
  (`~openai/gpt-astra-latest`).
- **Passkeys for users.**
  - The login page has a full-width «ورود با کلید عبور (اثر انگشت / چهره)» button.
  - Password users with no passkey get a dismissible invitation on the new-chat screen.
  - The button and the settings row are hidden where the browser has no WebAuthn.
  - Passkeys still need the site on HTTPS (see `docs/saas/DEPLOY_COOLIFY.md`).

### Changed
- The on-server model moved from «محرمانه» to its own «لوکال» group.
- «ChatGPT — محرمانه» now runs `openai/gpt-6.1-sol`, which has ZDR endpoints.
- With `modelSpecs.enforce` on, a principal whose access rules leave no spec is refused instead
  of falling through to an unchecked endpoint.

## [0.12.1] - 2026-10-27

### Removed
- **Langfuse**, which HiveGPT does not use:
  - the «پایش هوش (Langfuse)» settings tab and its connection form;
  - the "open in Langfuse" / "view session" links in the trace viewer, token usage card and
    shared-chat page;
  - the `/api/admin/langfuse` admin API with its handlers, data-provider endpoints and types;
  - the session-link lookup on shared links and the `langfuseConnectionAccess` capability
    check, so `/api/config` makes fewer DB calls on every load;
  - the fanout gateway (`otel/langfuse-fanout`, both `*langfuse-fanout.yml` compose files and
    the Helm templates/values) and the `LANGFUSE_*` block in `.env.example`;
  - 32 Langfuse translation keys.

  The core tracing code stays; it does nothing unless `LANGFUSE_*` credentials are set.

## [0.12.0] - 2026-10-27

### Changed
- **Faster login and app entry.** `/api/models` now keeps OpenRouter's model list (and its prices)
  for 1 hour instead of 2 minutes (`MODELS_CACHE_TTL_MS` overrides it). A failed fetch is
  remembered for 60 s, so a slow or unreachable OpenRouter no longer makes every page load
  wait its 5 s timeout. `/api/config` no longer waits up to 1.5 s for the tgju rate: it uses
  the yaml rate and the live one replaces it in the background. Both caches are filled at
  server start (`warmStartupCaches`).
- **New blue logo**: a rounded blue hexagon with a white chat bubble and a spark. Favicons, app
  icons and the PWA/browser theme colour (`#2563EB`) are updated too.
- **No preselected model.** The «Gemini Flash» spec is no longer `default`, and the legacy
  "first spec" fallback is gone. A new chat shows «انتخاب مدل» with a highlighted selector and
  remembers the user's last pick. A message cannot be sent until a model is chosen; trying
  shows «لطفاً اول یک مدل هوش مصنوعی انتخاب کنید» and opens the selector.
- **Week start**: a «شنبه» option was added, and «خودکار» follows the app language, so a Persian
  UI starts on Saturday even in an English browser.
- **Speech settings in Persian**: «فارسی (ایران)» is first in the language list, language names
  are shown in the UI language, Persian is the default speech language for a Persian UI, and
  Persian browser voices are listed first.
- **Sidebar read/unread**: unread chats get a green dot and a bold title; read chats have a
  dimmed grey icon and muted title. The open chat is never dimmed.
- **Automatic titles**: when the title model is off (local models) or fails, the chat is titled
  from the first words of the user's first message instead of staying «چت جدید».
- Clearer Persian copy: Fork is now «کپی در گفت‌وگوی جدید», with plain explanations of each option.
  The LaTeX toggle is «نمایش فرمول‌های ریاضی (LaTeX)» with a plain explanation, and Langfuse is
  «پایش هوش (Langfuse)».
- «لغو همه کلیدهای API» is shown only when some endpoint accepts a user's own key; the Langfuse
  tab additionally requires the ADMIN role on the client.

### Added
- `.kiro/skills/hivegpt-ui-ux/SKILL.md`: HiveGPT UI/UX rules (palette, RTL, Persian microcopy,
  required states, accessibility, pre-merge checklist).

## [0.11.0] - 2026-10-26

### Added
- **One admin page instead of admin controls everywhere.** `/admin` is now a hub with four tabs:
  - داشبورد: sales, spend, margin, the rate, top models.
  - کاربران و اعتبار: user list and the grant dialog.
  - دسترسی کاربران: switches for what the USER role may use. It has new role routes for
    bookmarks, web search, file search, file citations and temporary chat, next to the
    existing ones.
  - حالت پیشرفته: a per-browser switch for the admin's own builder tools.
- **Model list by AI brand, with brand icons:** Claude, ChatGPT, DeepSeek, Gemini, Grok,
  GLM, Qwen and Perplexity, then «ابزارها», «محرمانه» and (admins only) «ادمین». There are
  23 specs on `~…-latest` ids, and the older spec names are kept so old chats continue.
- `interface.permissionSync: 'seed'`. The yaml's permission values are written once per
  role, and again only when they change in the yaml. Each role stores a fingerprint of what
  was applied (`configSync`), so switches flipped on the admin page survive restarts.
- GLM gets its own provider icon id (`zhipu`, aliases `glm`, `zai`, `zhipuai`, `chatglm`).
- **Admin-only uncensored local model.** Two new specs in an «ادمین» group run
  `huihui_ai/Qwen3.6-abliterated:35b` (Qwen 3.6, 35B MoE with 3B active; refusals removed
  by abliteration) on the `ollama` container as `hivegpt-uncensored`:
  - «بدون سانسور — سریع» answers directly. Its endpoint `LocalUncensored` sends
    `reasoning_effort: none`, which Ollama maps to thinking off.
  - «بدون سانسور — برنامه‌نویسی (فکر عمیق)» thinks first. The thought streams into the
    collapsible thinking row.
  - Both are free and excluded from memory, and nothing leaves the server.
- **`adminOnly` on model specs.** The spec is removed from the app config of every role
  except ADMIN, including a caller that names no role. Other roles therefore neither see it
  nor pass `modelSpecs.enforce` with it.
- `ollama` entrypoint builds every local model through one `build` step. New variables:
  `LOCAL_MODEL_UNCENSORED` (`none` skips the download) and `LOCAL_MODEL_UNCENSORED_CONTEXT`
  (16384).

### Changed
- **The admin chats on exactly the users' interface.** `adminFullAccess` no longer turns on
  the model selector, parameters or presets for admins; it only keeps the ADMIN role's
  permissions and lifts `modelSpecs.enforce` for them.
  - Outside advanced mode, `useHasAccess` reads the USER role for an admin.
  - The inline admin-settings buttons inside panels show only in advanced mode.
- **Users never see the host's name.**
  - The OpenRouter endpoints show as «HiveGPT» (`modelDisplayLabel`). Errors, icon titles
    and alt text use that label instead of the endpoint id.
  - Icons follow each model's maker.
- `LOCAL_MODEL_MEMORY` default 32g (was 8g): the 35B model holds about 22 GB while loaded.

### Not done / Known limitations
- **The 35B model itself was not run here.** It downloaded, but loading it was killed by the
  sandbox's memory limit (~22 GB resident). The production VM has 64 GB.
  - The full chat flow was verified with a small thinking model (`qwen3:0.6b`) standing in
    as `hivegpt-uncensored` on a real Ollama, against the production server build.
  - Verified: admin sees both specs and users do not. A user request rewritten to the admin
    spec is refused ("Invalid model spec"). «سریع» answers with no thinking step; «فکر عمیق»
    streams its thinking.
- Speed and answer quality of the real model on the ESXi VM are not measured.
- "Uncensored" means fewer refusals, not none. Abliteration can lower quality a little, and
  the political bias in Qwen's training data is not removed.
- The first start downloads about 23 GB. Until that finishes, the admin specs answer
  "model not found".
- Switching between «داخلی» and the admin model reloads (one model in memory at a time).
- User-facing replacement of `gemma3:4b` is not part of this release (next step).
- The UX was checked in headless Chromium against the production server build:
  - the admin and the user get the same chat controls;
  - brand order, icons, and no host name anywhere in the picker or in a failed reply;
  - an access switch reaches the user, and is kept after a server restart;
  - advanced mode adds the admin tools.

  Real model replies were not tested (the test key was fake).
- The «ادمین» group is the one thing in the admin's picker that users do not have.
- Advanced mode is stored per browser, not per account.
- A spec like «پرسش از فایل‌ها» uses Claude. If the admin turns off file search for users,
  the spec stays in the list but cannot search files.
- `MermaidBlockIds.test.tsx` fails here (1 test). It fails the same way with this release's
  changes reverted, so it is not caused by them.

## [0.10.0] - 2026-10-25

### Added
- **Admins see the full interface** (`interface.adminFullAccess: true` in the SaaS config).
  Users keep the simplified one.
  - Admins get the model selector with every endpoint (OpenRouter, OpenRouterPrivate, Local),
    parameters and presets. `modelSpecs.enforce` is lifted for them only.
  - The ADMIN role is put back to its defaults on every start: prompts, bookmarks, MCP,
    Skills, agent builder, marketplace and so on. Before, the yaml values meant for users were
    written onto ADMIN too.
- **Prices in Toman.** `interface.currency` takes `code: IRT` and an optional
  `live: { source: tgju }`. The server reads the free-market dollar (`price_dollar_rl`) from
  tgju.org every 30 minutes, with no extra fee on top.
  - The yaml `rate` is the fallback until the first reading arrives.
  - A failed read keeps the last good rate and is retried once a minute.
  - The startup config reports which rate is in use (`currencyRate`).
- **New balance display `pack`.**
  - Before a pack is granted, users see the share of the trial used and the pack prices in
    Toman (rounded up to 1,000 Toman).
  - After a pack is granted, they see the remaining credit in Toman.
  - The prices come back once the pack is spent.
- **The admin page shows Toman next to every dollar figure,** plus the rate, its source and
  its time. The grant dialog shows each pack's Toman price.
- **HiveGPT logo, favicon and app icons** (honeycomb hexagon with a chat bubble).
  `node scripts/brand-icons.mjs` renders the PNGs from `client/public/assets/logo.svg`.
- **Passkeys are on** (`ALLOW_PASSKEY_LOGIN=true`, `PASSKEY_RP_NAME=HiveGPT`). The passkey
  code was already upstream and was off.

### Changed
- **Local model speed.** The `ollama` service builds `hivegpt-local` from `gemma3:4b` with
  `num_thread` = `LOCAL_MODEL_THREADS` (12) and `num_ctx` 8192. The CPU limit is 12 (was 2).
  - Ollama started one thread per visible vCPU (24) inside a 2-CPU limit. That gave the
    0.2 tokens/s in the production log.
  - Reproduced here: 8 threads pinned to 2 CPUs ran at 0.03 tokens/s; 2 threads on the same
    CPUs ran at 6.7 tokens/s.
- Login, register and password-reset fields: the value and the label are centered, and so
  are the error and notice texts. Social and passkey buttons use `gap` so RTL spacing is right.
- The PWA theme colour is honey (`#F59E0B`). Favicon links carry `?v=hive1`, so browsers drop
  the cached LibreChat icon.
- Docs (`DEPLOY_COOLIFY.md`, `BILLING.md`, `IDEAS.md`): HTTPS, passkeys, admin view, ESXi VM
  tuning and Toman pricing.

### Fixed
- **Signed out on every reload or typed URL (e.g. `/admin`) over plain HTTP.** Production
  cookies were always `Secure`, and browsers drop those on `http://`. An explicit `http://`
  `DOMAIN_SERVER` now gets non-Secure cookies, and `https://` stays Secure.
  `SESSION_COOKIE_SECURE` still forces either way and is now passed through the compose file.
- **Passkey button no longer shows where it cannot work.** It is hidden unless an origin is
  HTTPS or localhost, since browsers expose WebAuthn only there.
- **No lone «یا» divider under the login form.** The divider counted providers listed in
  `socialLogins` (OpenID) even when they were not configured.

### Not done / Known limitations
- Verified against a real production server build (in-memory MongoDB, the SaaS yaml, the
  production client bundle) in headless Chromium.
  - On an `http://` domain: no Secure cookie; the session survives typing `/admin` and a
    reload; centered login fields; no divider; new logo and favicon.
  - Admin config and permissions vs. user; admin selector lists raw endpoints, user sees
    only the spec groups.
  - Live tgju rate (269,500 Toman at test time); Toman prices before a pack, remaining Toman
    after a grant.
  - On `localhost`: a passkey registered with a virtual authenticator, then a sign-in with
    the passkey alone.
- Unit tests pass: client (12,832), packages/api, data-provider and data-schemas.
- **Not deployed.** The Docker image was not built and the stack was not run on Coolify.
- **Passkeys need HTTPS.** The production domain is served over `http://` today, so the
  passkey button stays hidden there until the domain is switched to `https://`.
- `num_thread` was confirmed in Ollama's log (`n_threads = 2` from the Modelfile) on a native
  Ollama 0.40.11 here. Speed on the production VM was not measured. If the VM does not expose
  AVX2, it stays slow; see the ESXi section in `DEPLOY_COOLIFY.md`.
- Whether the production server (Hetzner) can reach `call1.tgju.org` was not checked. If it
  cannot, the yaml rate (270,000 Toman) is used and the admin page says so.
- The Toman price follows the live rate, so it moves with the market; there is no price lock
  between showing a price and granting the pack (there is no payment gateway yet).
- The logo is an original design made here, not a professional brand asset.
- Admin role permissions are reset to the ADMIN defaults on every start while
  `adminFullAccess` is on; per-permission edits for ADMIN do not persist.
- Users get repeated `403 /api/tags` in the server log because bookmarks are off for them.
  This is upstream behaviour and was not changed.

## [0.9.0] - 2026-10-25

### Added
- **Full Persian translation.** All 3749 UI strings now have Persian text; before, 2337 fell
  back to English. The strings follow one glossary, use the half-space (ZWNJ) correctly,
  and button labels are short ("حذف", not "حذف کنید"). Every placeholder and tag was checked
  against the English source by a script.

### Changed
- **Persian and right-to-left by default.** A visitor with no saved language gets Persian,
  right-to-left from the first frame (`<html lang="fa" dir="rtl">`), whatever the browser
  language. This includes the login and register pages. A language picked in Settings still
  wins, and "Auto detect" still follows the browser.
- **The welcome greeting keeps Persian letters joined.** The letter-by-letter animation put
  each letter in its own box, so «چطور» showed as «چ ط و ر». Persian/Arabic words now animate
  as whole words. Copying the greeting gives the text once instead of twice.
- **Less clutter for users** (`config/librechat.saas.yaml`): the prompt library, bookmarks
  and the LibreChat mascot (Lia) are off.
- **The footer no longer advertises LibreChat.** `docker-compose.yml` sets a default
  `CUSTOM_FOOTER`: «HiveGPT ممکن است اشتباه کند. اطلاعات مهم را بررسی کنید.»
- The admin page shows a translated role badge instead of the raw `ADMIN`.

### Fixed
- `THEME_CACHE_EPOCH` is bumped, so browsers that cached the theme before v0.7.0 pick up the
  Vazirmatn font. v0.7.0 changed the default fonts without bumping it.

### Not done / Known limitations
- Checked in headless Chromium against the real server (login, welcome screen, account menu,
  settings, admin page; desktop and mobile). Not checked on a real phone or in Safari.
- The translation was written by AI with one glossary and checked by script plus spot
  checks. A native-speaker review of long help texts is still worth doing.
- The logo and icons are still LibreChat's.
- To bring back the prompt library or bookmarks, set `prompts`/`bookmarks` to `true` in the
  yaml.

## [0.8.0] - 2026-10-25

### Added
- **In-app admin page at `/admin`**, visible only to users with the ADMIN role. An «Admin»
  item appears in the account menu for admins; other users get a 403 from its APIs.
  - Summary cards: users, credit sold, credit spent, estimated provider cost, margin and
    unused credit, plus the top models by spend.
  - A user table with search, a usage bar per user and an «Add credit» dialog (pick a pack
    or enter a USD amount). Grants go through the same `createTransaction` path as before.
- New admin APIs: `GET /api/admin/balance/users` (search, paging) and
  `GET /api/admin/balance/summary`, backed by `listUsersWithBalances` and
  `getBillingSummary` in data-schemas.

### Changed
- `config/librechat.saas.yaml` hides builder/operator features from end users: MCP servers,
  Skills, Agent API keys (`remoteAgents`) and the build-info panel. Langfuse tracing was
  already server-side only.

### Not done / Known limitations
- Not checked in a real browser: the browser tool could not reach the local test server.
  Verified with unit tests (client 392, packages/api billing 43, data-schemas billing) and a
  live API smoke run against the real server (9/9: 403 for non-admins, user list, grant,
  summary, interface flags, `/admin` page shell).
- No per-user usage history or charts over time yet.
- Admin page strings are English only (Persian translation deferred).
- "Estimated provider cost" divides spend by the primary `priceMultiplier`, so it is
  approximate when endpoints use different multipliers.

## [0.7.0] - 2026-10-25

### Added
- **Vazirmatn font for Persian.** The variable Vazirmatn font (weights 100–900, SIL OFL 1.1,
  licence beside the file) is bundled as `@librechat/client/fonts/Vazirmatn-Variable.woff2`.
  - The default UI, display and dialog-title stacks are now `Vazirmatn, Inter, sans-serif`,
    in `defaults.css`, the Tailwind preset and the theme registry.
  - The face's `unicode-range` covers only Arabic-script ranges plus ZWNJ/ZWJ, so Persian
    renders in Vazirmatn and Latin text, numbers in English and code keep Inter/Roboto Mono.

### Not done / Known limitations
- Not checked in a browser. Verified that the file ships in `packages/client/dist/fonts`,
  and the theme tests (client 1148, data-provider 2981) pass with the new defaults.
- Bundled themes that name their own font (e.g. ClickHouse) do not get Vazirmatn.

## [0.6.0] - 2026-10-25

### Changed
- The product is named **HiveGPT**:
  - the browser tab title and meta description (`client/index.html`)
  - the installable-app (PWA) name
  - the `APP_TITLE` default in `docker-compose.yml` and `.env.coolify.example`
  - the user-facing English and Persian strings that named LibreChat

  Internal identifiers stay unchanged so stored data keeps working: the MongoDB database name,
  package names and code comments.

### Not done / Known limitations
- The logo, favicon and PWA icons are still LibreChat's (no HiveGPT artwork provided yet).
- Coolify keeps an existing `APP_TITLE=LibreChat` variable; it must be changed to `HiveGPT`
  by hand in the Coolify UI.
- Not checked in a browser; the client build was not re-run for this change.

## [0.5.0] - 2026-10-25

### Added
- `npm run make-admin -- <email> <password> [name]`: a non-interactive way to create an
  administrator from the container terminal, or to turn an existing account into one with a
  new password.
  - New accounts are created through the normal registration path with `emailVerified: true`.
  - Existing accounts are updated through `updateUser` with the same password-reset stamp as
    `reset-password`. Their sessions are revoked and the cached auth document is evicted.

### Not done / Known limitations
- Verified against an in-memory MongoDB: create, promote with password reset, rejection of
  passwords under 8 characters, and the stored role, verification flag and bcrypt hash.
- Not run inside the deployed container. A login through the web UI after the script was not
  tested.

## [0.4.2] - 2026-10-25

### Fixed
- SearXNG crash loop on Coolify: `"/etc/searxng/settings.yml" is not a valid file`. Coolify
  copies only the compose file to the server, so the bind-mount source
  `./deploy/searxng/settings.yml` did not exist there and Docker mounted an empty directory in
  its place. The settings are now baked into a small image built from
  `deploy/searxng/Dockerfile`, and the compose has no bind mounts left.
- `SCHEDULES_SINGLE_PROCESS=true` (the stack runs one `api` replica) removes the
  `[schedules] scheduler NOT started` error from the api log.

### Not done / Known limitations
- The SearXNG image build was not run here (no container runtime). The fix follows the image's
  entrypoint, which requires `/etc/searxng/settings.yml` to be a regular file.
- Web search itself has not been tested on the deployed stack yet.

## [0.4.1] - 2026-10-25

### Fixed
- Coolify domain: the `api` container now listens on port 80 and uses `SERVICE_URL_API`, so the
  domain is entered without a port. Previously the domain needed `:3080`, and Coolify's
  `SERVICE_URL_API_3080` value carried `:3080` into `DOMAIN_CLIENT`/`DOMAIN_SERVER`, which put
  the port into links and auth redirects.

### Changed
- `DEPLOY_COOLIFY.md`: leave the domain fields of internal services empty; table of what
  each service is for.

### Not done / Known limitations
- Port 80 was verified by booting the server natively (`/health` → 200). It was not verified
  inside the Docker image or on Coolify. The image runs as root, so binding port 80 is expected
  to work there.
- Existing Coolify deployments keep their old `SERVICE_URL_API_3080` variable. Remove the `:3080`
  domain and set the plain domain again on the `api` service.

## [0.4.0] - 2026-10-25

### Added
- **Long-term memory.** `memory` is configured in the SaaS config, the agents `memory`
  capability is enabled, and the Personalization settings are shown. A memory agent
  (`google/gemini-3.8-flash`, "active but careful" instructions, five keys, 2000-token limit)
  runs after each turn. Saved memories reach the chat as the existing "Updated saved memory"
  row, which can be expanded to show the saved value.
- **Memory usage is billed.** The memory agent's token usage is charged to the user at its
  endpoint's marked-up rates as `context: memory` transactions. Upstream never billed it. A model
  call is still billed when the run fails after it.
- `memory.excludeEndpoints`: chats on the listed endpoints neither read nor write memory.
- **Confidential chats.** The `OpenRouterPrivate` endpoint sends
  `provider: { zdr: true, data_collection: 'deny' }` with every request, its title calls, and
  the memory agent. Three "محرمانه" specs (Gemini Flash, Claude Sonnet, GPT, with concrete ZDR
  model ids) hide the tool badges.
- **Local model.** An `ollama` service (`gemma3:4b`, CPU and memory limits, idle unload) and a
  `Local` endpoint, free for users, with no title calls and excluded from memory. It is offered
  as the "داخلی (کاملاً محرمانه)" spec.
- `docs/saas/IDEAS.md`: search roadmap (Serper + Jina, Firecrawl, local reranker) and a
  "better than ChatGPT and Claude" list.

### Fixed
- **Pricing for a second OpenRouter endpoint.** Live `/models` prices were loaded only for an
  endpoint literally named "OpenRouter". Any other endpoint on OpenRouter's base URL was billed
  at fallback table rates without the price multiplier. Prices now load for any endpoint that
  `isOpenRouterEndpoint` identifies.
- **Background memory saves were invisible in the chat.** The UI hid every memory attachment
  that carried a `toolCallId`, and the memory agent's attachments always carry one, although
  that call is never part of the message. The row is now hidden only when the message itself
  renders that tool call.

### Changed
- `mapCollectedMetadataToUsage` and its types moved to `packages/api/src/agents/metadata.ts`
  (re-exported from `activityLabels/host`), so the memory module does not import the whole
  endpoint stack.

### Not done / Known limitations
- **No real OpenRouter request.** A mock OpenRouter server stood in front of the real LibreChat
  server (in-memory MongoDB, production config with only the base URL swapped) and recorded
  every request. It verified:
  - the ZDR params on every private chat, title and memory request, and none on regular chats
  - billing at 1.3× the live prices, for the second endpoint too
  - the memory save and the memory charge
  - the memory attachment event in the chat stream

  Whether OpenRouter honours ZDR for each listed model was not checked live. Its
  `/endpoints/zdr` list did show Google, Azure and Bedrock endpoints for the three models.
- **The local model ran through the real chat flow,** on a native Ollama with `gemma3:4b`. It
  answered correctly in Persian, cost 0, and sent no memory or title requests. The `ollama`
  container itself and its pull-on-start entrypoint were not run (no container runtime).
- Uploading a file in a confidential chat still embeds it through the regular, non-ZDR
  OpenRouter path. Web and file search are only hidden there, not enforced off.
- The memory notice was verified with component tests and the stream event, not in a browser.
- `qwen3:1.7b` (wrong answer in Persian) and `qwen3:4b` (long English reasoning, 2–7 min) were
  tried and rejected for the local model.

## [0.3.0] - 2026-10-23

### Added
- Web-search reranking. The SaaS config no longer pins `rerankerType: none`. Jina is used when
  `JINA_API_KEY` is set, otherwise Cohere when `COHERE_API_KEY` is set, otherwise no
  reranking. Both keys are passed through `docker-compose.yml`. Pinning a reranker without a
  key is avoided on purpose, because it turns web search off (verified: `authenticated: false`).

### Changed
- File-search embeddings default to `openai/text-embedding-3-large` at 1536 dimensions
  (`EMBEDDINGS_MODEL` / `EMBEDDINGS_DIMENSIONS`), which gives stronger multilingual and Persian
  retrieval than `-3-small`. Files embedded with another model must be re-uploaded.
- rag_api sends raw text to the embeddings API (`RAG_CHECK_EMBEDDING_CTX_LENGTH=False`) instead
  of tiktoken token ids, which non-OpenAI models routed through OpenRouter may not accept.

### Not done / Known limitations
- **The new embedding model was not called.** There was no OpenRouter key and no container
  runtime here. OpenRouter documents the `dimensions` parameter, and rag_api forwards it for the
  `openai` provider, but no file was actually embedded. This also leaves open whether the
  previous token-id default ever worked against OpenRouter.
- The reranker choice was verified with the real `loadWebSearchAuth` for no key, Jina, Cohere
  and both. No live search or rerank request was sent.
- Reranking applies to web search only. rag_api has no reranker, so file-search ranking is
  pure vector similarity with 5 chunks per file.
- Reranker and embedding costs are not charged to users.

## [0.2.0] - 2026-10-23

### Added
- Low-balance notice above the composer. It shows a warning at 90% of the allotment used and an
  alert when credits run out, and can be dismissed until the state changes. Its "Buy a pack"
  button links to the new optional `balance.purchaseUrl` (http(s) only). Without that URL the
  notice shows no button.
- Optional OpenID Connect login next to email/password. `registration.socialLogins: ['openid']`
  is set in the SaaS config, and `docker-compose.yml` now carries the `OPENID_*` variables, with
  `OPENID_SESSION_SECRET` generated by Coolify. The button appears only when issuer, client id
  and secret are set.
- `docs/saas/IDEAS.md`: a checklist of ideas and follow-up work (payment gateway, OTP, passkey,
  translation, ...). It replaces `docs/saas/ROADMAP.md`.

### Changed
- `docker-compose.yml`: `ALLOW_SOCIAL_LOGIN` is now `true`, so configured providers render, and
  `ALLOW_SOCIAL_REGISTRATION` defaults to `true` and is configurable.

### Removed
- `docs/saas/ROADMAP.md` (merged into `IDEAS.md`).

### Not done / Known limitations
- **OpenID was not tested with a real identity provider.** The server booted with an
  unconfigured setup: the button was hidden and email login worked. It also booted against
  Google's real issuer with a fake client: discovery succeeded, `/oauth/openid` redirected to
  Google's authorize URL, and email login still worked. The callback and user creation were
  not exercised.
- With OpenID unconfigured, `GET /oauth/openid` answers 500 (upstream behaviour; no button
  links there).
- The notice strings are English only (Persian translation is deferred; see `IDEAS.md`).
- The Docker image and the Coolify deployment were still not built or run here (no container
  runtime). The notice was verified with component tests and the client typecheck, not in a
  browser.
- Login is by email + password, as upstream. The username is collected at registration but
  cannot be used to sign in.

## [0.1.0] - 2026-10-23

### Added
- Credit packs: `balance.packs` in `librechat.yaml` (id, label, credits). An admin grants a
  pack, or a raw credit amount, through `POST /api/admin/balance/grant` (needs `manage:users`)
  or `npm run grant-pack`. The grant is recorded in the transaction ledger
  (`context: pack` / `admin`) and stored on the balance as `packId`, `packLabel`,
  `packAllotment` and `packGrantedAt`. Leftover credits carry over into the new allotment.
- Admin lookups `GET /api/admin/balance/packs` and `GET /api/admin/balance/user?email=|userId=`
  (needs `read:users`).
- `endpoints.custom[].priceMultiplier`: scales every billed rate (prompt, completion, cache) of
  an endpoint, so users pay the OpenRouter USD price times the deployment margin. The value is
  never sent to clients.
- OpenRouter cache prices (`input_cache_read`, `input_cache_write`, `input_cache_write_1h`) are
  read from `/models` and used for cache-token billing.
- The usage bar measures spend against the last granted pack and names it
  ("Current pack: …"). The bar also appears in the account menu under the email.
- `config/librechat.saas.yaml`: OpenRouter-only configuration. It includes eight Persian
  model specs (fast, smart, GPT, economy, pro, research, Perplexity, documents), a
  ChatGPT-style simplified interface, a percent-only balance display, a free trial, three
  packs, and web search via self-hosted SearXNG with the Keenable reader.
- `docker-compose.yml` for Coolify. It builds the multi-stage `Dockerfile.multi`
  (`api-build` target) and runs MongoDB with auth, Meilisearch, pgvector, rag_api
  (embeddings through OpenRouter) and SearXNG. Secrets come from Coolify magic variables.
  Also added `.env.coolify.example` and `deploy/searxng/settings.yml`.
- Persian documentation in `docs/saas/`: software map, billing, Coolify deployment and roadmap.
- Persian translations for the balance surfaces.
- `VERSION` file and this changelog.

### Changed
- `docker-compose.yml` is now the production/Coolify stack. The upstream development compose
  was replaced.
- Persian `com_nav_balance` now reads «موجودی». It previously read «تعادل», which means
  equilibrium.

### Fixed
- OpenRouter router models that advertise a price of `-1` (dynamic, e.g. `openrouter/fusion`)
  were billed at the absolute value, i.e. **$1 per token**. They are now left out of the
  fetched price table and fall back to LibreChat's default rate resolution.
  `openrouter/auto` keeps its fixed estimate.

### Removed
- All GitHub Actions workflows (`.github/workflows/*`). Builds, tests and linters run locally;
  the commands are in `README.md`.

### Not done / Known limitations
- **Not deployed on Coolify, and the Docker images and compose stack were never built or
  started**: the build sandbox has no working container runtime. Neither were the
  `searxng` settings, the `rag_api` → OpenRouter embeddings path, the MongoDB auth URI or the
  healthchecks. The compose file was only checked by reading it against the Coolify docs.
- **No real chat completion ran** (no OpenRouter key was available). Deduction at marked-up
  prices is covered by an integration test that calls `spendTokens` with a price table
  produced by `processModelData` + `applyPriceMultiplier` against MongoDB. It was not
  observed end to end through a streamed chat.
- Verified locally against an in-memory MongoDB with the production client build:
  - server boot with `config/librechat.saas.yaml`
  - registration and login
  - the startup config (packs, eight specs, model selector hidden, multiplier not exposed)
  - the trial balance
  - admin grant, lookup and 403 for non-admins
  - the live OpenRouter model fetch (468 models)
  - the `grant-pack` CLI

  The CLI was **not** run inside the Docker image.
- Per-request provider fees (OpenRouter `web_search` pricing, e.g. Perplexity Sonar) and
  rag_api embedding costs are not charged to users.
- Usage paths other than the custom-endpoint chat flow (e.g. automatic summarization) were not
  checked for the multiplier.
- The Perplexity spec relies on the model's own search. Whether LibreChat renders
  OpenRouter's citation annotations for it was not checked.
- Payment gateway, phone/OTP login, and an admin UI for packs are not implemented
  (see `docs/saas/IDEAS.md`).
- Only the balance strings were translated to Persian. About 60% of the Persian UI is still
  untranslated upstream.
- The first commit on the branch was made with git hooks disabled because dependencies were
  not installed yet. It only deletes workflow files.
- `packages/api/src/middleware/__tests__/concurrency.cache_integration.spec.ts` needs a live
  Redis and was not run.
