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
- Sizes on wide screens: 64 px headline (52 for a long one), 44 section heading, 52 codes on the host pages (32 in the popup), 24 item heading and the list of services, 20 lead, 16 body, 14 and 13 notes. On a phone the headline is 40 and a section heading 32. Inputs on the pages are 16 px so iPhones don't zoom in.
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
| `--accent`, `--accent-hover`, `--accent-ink` | #d92f2f, #c22626, #fff | the red button, the same under the pointer, and its text |
| `--on` | #35c46a | connected, talking |
| `--bad` | #ff8077 | errors, Stop, mic off (text on dark) |
| `--stage` | #000 | behind a video |
| `--scrim` | black at 80% | under text or a button that sits on a picture |

Every text pair passes AA. Red `--accent` is never used for text on a dark surface; `--bad` is.

## Shape, layout, motion

- Radius 8 px everywhere. Round is only for dots, avatars and video bubbles. No shadows and no blur.
- One layout for every page, taken from the host page: the picture on the left, what to press on the right. The page is at most 1440 px wide with 64 px at the sides, and the picture takes two thirds of it.
- Start pages (`.hero`): the headline runs across the top. Under it the picture, and beside the picture the sentence (level with its top) with the red button right under it. On a phone: headline, picture, sentence, button.
- A guest's first screen is the same: whose party across the top, what's on at the left, the name field at the right.
- Host pages (`.room`): the picture and its controls on the left, a 360 px side column with the code, the link and the people. The code is the biggest thing in it, because it gets read out loud. Until a screen is picked, the red button sits in the empty picture. In the watch party the host's chat lives in that column from 1000 px up; below that it slides over.
- `sync.html`: numbered steps with the screenshot under what to do. While installing, the heading stays in view beside the steps. Starting a party is two steps side by side, then the show at full size. The services are in even columns with a line above each. "Good to know" is a list with a line between items: the name on the left, the answer on the right.
- Motion: 150 to 250 ms, ease-out, transform and opacity. With reduced motion, reactions fade instead of flying.

## Components

- Buttons: one red button per group, the rest gray, `quiet` (outline) for leaving. 44 px tall on pages (52 px for the red one on a start page), 40 px in the popup.
- Inputs always have a label. A placeholder is only an example.
- Links that look like buttons (`.btn`) react to the pointer like buttons.
- Focus: a 2 px near-white outline.
- Status dot: hollow ring is off, green is connected, red square is live. Text always says it too.
- Icons: 24 px grid, 2 px stroke, round joins. As `<span class="i i-name">` from `theme.css`, or inline SVG in `content.js`. Emoji are only for reactions and avatars.

## Changelog

- 2026-12-30: bigger headlines, and one layout for start, guest and host pages. Colors, font and wording unchanged.
- 2026-12-30: charcoal and red, start pages with screenshots, host pages with a side column, illustrated install steps.
