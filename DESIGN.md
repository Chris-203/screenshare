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
- Sizes: 13, 14, 16, 18, 20, 28, 36 (codes), 40 px, and 48 px headings on wide screens. Inputs on the pages are 16 px so iPhones don't zoom in.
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
| `--on` | #35c46a | connected, talking |
| `--bad` | #ff8077 | errors, Stop, mic off (text on dark) |

Every text pair passes AA. Red `--accent` is never used for text on a dark surface; `--bad` is.

## Shape, layout, motion

- Radius 8 px everywhere. Round is only for dots, avatars and video bubbles. No shadows and no blur.
- Start pages (`.hero`): text and one button on the left, a picture of the tool on the right. On a phone the picture comes first.
- Host pages (`.room`): the picture and its controls on the left, a 340 px side column with the code, the link and the people. In the watch party the host's chat lives in that column from 1000 px up; below that it slides over.
- `sync.html`: numbered steps, what to do on the left and a screenshot on the right.
- Motion: 150 to 250 ms, ease-out, transform and opacity. With reduced motion, reactions fade instead of flying.

## Components

- Buttons: one red button per group, the rest gray, `quiet` (outline) for leaving. 44 px tall on pages, 40 px in the popup.
- Inputs always have a label. A placeholder is only an example.
- Focus: a 2 px near-white outline.
- Status dot: hollow ring is off, green is connected, red square is live. Text always says it too.
- Icons: 24 px grid, 2 px stroke, round joins. As `<span class="i i-name">` from `theme.css`, or inline SVG in `content.js`. Emoji are only for reactions and avatars.

## Changelog

- 2026-12-30: charcoal and red, start pages with screenshots, host pages with a side column, illustrated install steps.
