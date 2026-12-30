# DESIGN.md: Screenshare

The source of truth for how the pages and the extension look. Tokens live in `extension/theme.css`, shared controls and page layouts in `extension/ui.css`. If they disagree with this file, fix the CSS.

## Context

- What it is: small tools two people use to watch things together. Utility pages plus an overlay on top of someone else's video player.
- Main action per screen: share, start or join. Once connected, stay out of the way of the picture.
- Adjectives: direct, familiar, quiet.
- Mode: dark only. People use this in a dark room next to a video.
- Constraints: static files, no build, Safari on iPhone and iPad for viewers, WCAG AA.

## Direction

- Reference: Teleparty and the apps around it (Kosmi, Rave, Watch2Gether, Scener). Taken from them: a charcoal page, one red button, a picture of the app in use at the top, the services named early, and install steps with a screenshot each. Not taken: gradients, purple, glow, their logo or their font.
- The video is the brightest and most colorful thing on screen. The interface is neutral gray.
- Red is for the one button to press next, the current tab, an unread count and "your screen is live".
- Show, don't describe: pictures are real screenshots of these tools, never drawings of them. Start pages, and the "Watch" step on `sync.html`, play a silent 12 to 15 second clip; it pauses off screen, has a pause button, and stays a still with reduced motion. Only footage we may use, with its credit on the page.
- Refused: decoration that isn't the product, blurred glass, glow, emoji as icons.

## Typography

- Figtree (SIL OFL, variable), served from `extension/fonts/`. One family; hierarchy comes from size and weight (400, 600, 700).
- Mono: the system's, for links and addresses.
- Sizes: 13, 14, 16, 18, 20, 28, 32, 36 (codes), 40 px, and 48 px headings on wide screens. The popup sets its body at 15 px. A headline that is a whole sentence (`sync.html`) goes one size down: 32 px on phones, 40 px on wide screens. Inputs on the pages are 16 px so iPhones don't zoom in.
- On streaming sites `content.js` uses the system font, because it can't load ours there.

## Color

| Token | Hex | Use |
|---|---|---|
| `--bg` | #161616 | page |
| `--panel` | #1f1f1f | side column, chat, inputs, bars |
| `--raised` | #2e2e2e | ordinary buttons, requests |
| `--line` | #3d3d3d | dividers, hover |
| `--edge` | #7d7d7d | input and outline-button borders (3:1) |
| `--text` | #f4f4f4 | text, links, focus ring |
| `--muted` | #ababab | secondary text |
| `--accent`, `--accent-ink` | #d92f2f, #fff | the red button and its text |
| `--accent-press` | #c22626 | the red button under the pointer |
| `--on` | #35c46a | connected, talking |
| `--bad` | #ff8077 | errors, Stop, mic off (text on dark) |

Every text pair passes AA. Red `--accent` is never used for text on a dark surface; `--bad` is.

## Shape, layout, motion

- Radius 8 px everywhere. Round is only for dots, avatars and video bubbles. No shadows and no blur.
- Start pages (`.hero`): text and one button on the left, a picture of the tool on the right that runs to the edge of the window, never cropped. On a phone the picture comes first, edge to edge. This is the one thing the pages do that a template doesn't: the picture is the biggest thing on the page and nothing else breaks the margins.
- Host pages (`.room`): the picture and its controls on the left, a 340 px side column with the code, the link and the people. In the watch party the host's chat lives in that column from 1000 px up; below that it slides over.
- An empty stage holds the button that fills it: "Choose screen or window" sits in the middle of the host's empty screen, and moves to Switch window and Stop below once a screen is up.
- A guest's first screen (`.ask-title`) looks the same on both tools: a 32 px title, then the name, centered in the window.
- `sync.html`: numbered steps, what to do on the left and a screenshot on the right, lined up at the top. Lists (services, "Good to know") are rows between thin lines on the same columns, not cards.
- Motion: 150 to 250 ms, ease-out, transform and opacity. With reduced motion, reactions fade instead of flying.

## Components

- Buttons: one red button per group, the rest gray, `quiet` (outline) for leaving. 44 px tall on pages, 40 px in the popup.
- Inputs always have a label. A placeholder is only an example.
- Focus: a 2 px near-white outline.
- Links that look like buttons (`.btn`) get the same hover and press as buttons.
- Status dot: hollow ring is off, green is connected, red square is live. Text always says it too.
- Icons: 24 px grid, 2 px stroke, round joins. As `<span class="i i-name">` from `theme.css`, or inline SVG in `content.js`. Emoji are only for reactions and avatars.

## Changelog

- 2026-12-30: start page pictures run to the window edge, the share button sits in the empty screen, one look for both guest screens, ruled lists on `sync.html`, outline buttons use `--edge` as documented. Checked for generic patterns (gradients, cards in cards, feature tiles, glow, stacked border and shadow): none found.
- 2026-12-30: charcoal and red, start pages with screenshots, host pages with a side column, illustrated install steps.
