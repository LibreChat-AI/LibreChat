# Bundled assets and code in the motion studio worker

| Asset | Where | Source | License |
| --- | --- | --- | --- |
| Vazirmatn 33.003 (Regular, Bold, Black) | `public/fonts/Vazirmatn-*.ttf` | https://github.com/rastikerdar/vazirmatn (release v33.003) | SIL Open Font License 1.1, `public/fonts/Vazirmatn-OFL.txt` |
| Inter 4.1 (Regular, Bold) and Inter Display ExtraBold | `public/fonts/Inter*.ttf` | https://github.com/rsms/inter (release v4.1) | SIL Open Font License 1.1, `public/fonts/Inter-OFL.txt` |
| Tabler Icons 3.35.0, outline set (4,964 icons) | npm `@tabler/icons` (`tabler-nodes-outline.json`) | https://tabler.io/icons | MIT, © Paweł Kuna |
| Background music: `ambient`, `pulse`, `cinematic`, `lofi`, `uplift`, `suspense`, `playful`, `warm` | `public/music/*.mp3`, and 15 s samples in `client/public/assets/clip-music/*.mp3` | synthesised by `scripts/music.mjs` in this repository (original, no third-party recordings or samples) | CC0 1.0, `public/music/LICENSE.md` |
| Lucide icons 1.83.0 (`lucide-static`, resolved on demand as `lucide:name`) | npm `lucide-static` (`icon-nodes.json`) | https://lucide.dev | ISC |
| Phosphor Icons 2.1.1, regular weight (`@phosphor-icons/core`, resolved on demand as `ph:name`) | npm `@phosphor-icons/core` (`assets/regular/*.svg`) | https://phosphoricons.com | MIT, © 2023 Phosphor Icons |
| Remotion 4.0.544 (`remotion`, `@remotion/*`) | npm | https://www.remotion.dev | Remotion License: free for individuals and companies with up to 3 employees; larger companies need a company license (https://www.remotion.pro/license) |
| edge-tts 7.3.1 | pip, in the Docker image | https://github.com/rany2/edge-tts | LGPL-3.0 (called as a separate process; the voice service is Microsoft Edge's online TTS) |
| React 19 | npm | https://react.dev | MIT |

Music rule: only CC0 1.0 or public domain tracks are ever bundled. Attribution licences (CC BY,
CC BY-SA, Incompetech, Pixabay licence and similar) are excluded, no credit text is drawn on the
video, and `test/music.test.mjs` fails on any `music/manifest.json` entry with another licence.
Licence texts: https://creativecommons.org/publicdomain/zero/1.0/ and
https://commons.wikimedia.org/wiki/Commons:Licensing.

**Status:** no third party track has been fetched, heard or bundled. The eight tracks above are the
synthesised fallback. `music/candidates.json` lists places to look (Free Music Archive CC0,
OpenGameArt CC0, Wikimedia Commons and Internet Archive public domain); a track is added to
`music/manifest.json` (`origin: "fetched"`, `downloadUrl`, `sha256`) only after a person has
checked its licence page and listened to it. `scripts/fetch-music.mjs` then downloads it during
`docker build`, verifies the hash, normalises to -16 LUFS and fades the tail.

The 0.39 worker vendored the deenukhan/animation-styles films (MIT). They were removed in
0.40.0; none of their code or artwork remains.

Stock photos from Pexels (optional, only with `PEXELS_API_KEY` on the api) are free to use
under the Pexels License; HiveGPT shows a «Photo: <photographer> / Pexels» credit on every
stock image scene, as Pexels asks.

## Stock sources, illustrations and animations

Machine-checked rule: every file under `public/` and `assets/` needs an entry in
`assets/manifest.json` (source URL and a licence from CC0-1.0, PD, OFL-1.1, MIT, ISC), and
`test/assets.test.mjs` fails on a file without one or an entry with another licence. The manifest
sources are https://github.com/rastikerdar/vazirmatn, https://github.com/rsms/inter and
https://creativecommons.org/publicdomain/zero/1.0/.

Not bundled, on purpose (terms read from the official pages while building 0.40.43, see `docs/saas/clip-wizard-fa.md`):

- Open Peeps (https://www.openpeeps.com/) is CC0, but the pack is a Figma and SVG download that
  nobody has fetched and reviewed here, so no file is bundled. Add the SVGs under
  `assets/peeps/` with a manifest entry (`CC0-1.0`) when someone has.
- LottieFiles animations use the Lottie Simple License (https://lottiefiles.com/page/license):
  free for commercial use, but redistributed files must carry the same licence and may not be
  collected into a competing service. That is not on the manifest's allowed list, so no Lottie
  file is bundled until the owner approves those terms.
- Unsplash, Pexels, Pixabay and Openverse pictures are fetched at render time through their APIs
  and never stored in the repository. Their credit lines are saved on the job.
