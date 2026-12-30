# DESIGN.md: Screenshare

The source of truth for how the pages and the extension look. Tokens live in `extension/theme.css`, shared controls in `extension/ui.css`. If they disagree with this file, fix the CSS.

## Context

- What it is: small tools two people use to watch things together. Utility pages plus an overlay on top of someone else's video player.
- Main action per screen: share, start or join. Once connected, stay out of the way of the picture.
- Adjectives: direct, cozy, quiet, a bit theatrical.
- Essence: "lit sign, dark street".
- Mode: dark only. People use this in a dark room next to a video.
- Constraints: static files, no build, Safari on iPhone and iPad for viewers, WCAG AA.

## Aesthetic: Marquee

- Grounded in the letterboard over a small cinema: black condensed gothic letters on a backlit panel, between two rails, in a metal frame.
- Rule: **lit means on**. The warm panel color is only for the sign, the one button to press next, a connected dot, the selected option, and whoever is talking. Everything else is dark.
- Red means your screen is live, something is off, or something went wrong. Never decoration.
- Signature move: the join code is what's on the marquee. The sign shows the page's name until there's a code, then the code.
- Refused defaults: a centered card on near-black, a violet or green accent, blurred glass bars, emoji as icons.

## Typography

- Display: League Gothic (SIL OFL), for signs, page and section headings, and the site list. Uppercase on signs only.
- Body: Barlow 400 and 600 (SIL OFL). Both are served from `extension/fonts/`.
- Mono: the system's, for links and addresses.
- Sizes: 13, 14, 16, 20, 34, 44 px, and the sign, which scales with the page. Inputs on the pages are 16 px so iPhones don't zoom in.
- On streaming sites `content.js` uses the system font, because it can't load ours there.

## Color

| Token | Hex | OKLCH | Use |
|---|---|---|---|
| `--bg` | #0f1a1e | 0.21 0.018 223 | page |
| `--panel` | #17252a | 0.25 0.021 222 | bars, chat, inputs |
| `--raised` | #22343a | 0.31 0.026 221 | ordinary buttons, requests |
| `--line` | #3b5058 | 0.42 0.029 223 | dividers, sign frame, hover |
| `--text` | #e8eeec | 0.94 0.007 174 | text |
| `--muted` | #a3b5b8 | 0.76 0.020 209 | secondary text |
| `--lit` | #fbf0c4 | 0.95 0.058 96 | lit |
| `--lit-ink` | #1d1a10 | 0.22 0.019 93 | text on lit |
| `--red` | #ff8a73 | 0.76 0.147 32 | live, off, error |

Every text pair passes AA on `--bg`, `--panel` and `--raised`. Control borders are #6b8188 (3:1 or more against the surface they sit on).

## Shape, layout, motion

- Radius 4 px everywhere. Round is only for dots, avatars and video bubbles.
- No shadows and no blur. Something nearer to you is a lighter surface.
- Pages: sign across the full column, then two unequal columns (3:2). The host page puts the invite on the left and the screen on the right. `sync.html` keeps headings in a left column and text in a right one, at most 64 characters wide.
- Motion: 150 to 250 ms, ease-out, transform and opacity. With reduced motion, reactions fade instead of flying.

## Components

- Buttons: one lit button per group, the rest dark, `quiet` (outline) for leaving or stopping. 44 px tall on pages, 40 px in the popup.
- Inputs always have a label. A placeholder is only an example.
- Focus: a 2 px lit outline.
- Status dot: hollow ring is off, filled is connected, red square is live. Text always says it too.
- Icons: 24 px grid, 2 px stroke, round joins. As `<span class="i i-name">` from `theme.css`, or inline SVG in `content.js`. Emoji are only for reactions and avatars.

## Changelog

- 2026-12-30: first version, replacing the violet and green cards.
