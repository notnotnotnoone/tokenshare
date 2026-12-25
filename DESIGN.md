---
name: TokenShare
description: One dense board of liquid glass over the colors of the people sharing it.
colors:
  you: "oklch(0.81 0.155 65)"
  you-end: "oklch(0.7 0.19 42)"
  lime: "oklch(0.89 0.2 128)"
  lime-end: "oklch(0.76 0.19 155)"
  sky: "oklch(0.8 0.125 228)"
  sky-end: "oklch(0.62 0.18 255)"
  lilac: "oklch(0.78 0.125 300)"
  lilac-end: "oklch(0.63 0.19 284)"
  coral: "oklch(0.78 0.15 18)"
  coral-end: "oklch(0.66 0.22 8)"
  yellow: "oklch(0.9 0.165 98)"
  yellow-end: "oklch(0.78 0.17 72)"
  teal: "oklch(0.85 0.125 188)"
  teal-end: "oklch(0.68 0.12 205)"
  pink: "oklch(0.79 0.15 345)"
  pink-end: "oklch(0.65 0.23 332)"
  ink: "oklch(0.19 0.03 280)"
  danger: "oklch(0.55 0.21 20)"
  ground-light: "#e5e5e8"
  glass-light: "#ffffff"
  text-light: "#121214"
  muted-light: "#4a4a54"
  ground-dark: "#070708"
  glass-dark: "#0d0d10"
  text-dark: "#f7f7f8"
  muted-dark: "#bdbdc6"
  shadow: "#000000"
typography:
  display:
    fontFamily: "Roboto Flex Variable, system-ui, sans-serif"
    fontSize: "64px"
    fontWeight: 600
    lineHeight: 1
    letterSpacing: "-0.03em"
  figure-large:
    fontFamily: "Roboto Flex Variable, system-ui, sans-serif"
    fontSize: "44px"
    fontWeight: 600
    letterSpacing: "-0.03em"
  figure:
    fontFamily: "Roboto Flex Variable, system-ui, sans-serif"
    fontSize: "34px"
    fontWeight: 600
    letterSpacing: "-0.03em"
  hero:
    fontFamily: "Roboto Flex Variable, system-ui, sans-serif"
    fontSize: "28px"
    fontWeight: 600
    lineHeight: 1.12
    letterSpacing: "-0.022em"
  headline:
    fontFamily: "Roboto Flex Variable, system-ui, sans-serif"
    fontSize: "22px"
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: "-0.018em"
  lead:
    fontFamily: "Roboto Flex Variable, system-ui, sans-serif"
    fontSize: "16px"
    fontWeight: 600
    letterSpacing: "-0.01em"
  read:
    fontFamily: "Roboto Flex Variable, system-ui, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.42
  title:
    fontFamily: "Roboto Flex Variable, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 500
    lineHeight: 1.38
  body:
    fontFamily: "Roboto Flex Variable, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.38
  label:
    fontFamily: "Roboto Flex Variable, system-ui, sans-serif"
    fontSize: "12px"
    fontWeight: 500
    lineHeight: 1.38
rounded:
  bar: "3px"
  small: "9px"
  segment: "11px"
  control: "12px"
  card: "15px"
  tile: "20px"
  sheet: "28px"
spacing:
  gap: "10px"
  tile-y: "14px"
  tile-x: "16px"
  sheet: "24px"
components:
  button:
    textColor: "{colors.text-light}"
    rounded: "{rounded.control}"
    padding: "0 13px"
    height: "32px"
  button-solid:
    backgroundColor: "{colors.text-light}"
    textColor: "{colors.ground-light}"
    rounded: "{rounded.control}"
    padding: "0 13px"
    height: "32px"
  button-danger:
    backgroundColor: "{colors.danger}"
    textColor: "{colors.glass-light}"
    rounded: "{rounded.control}"
    height: "40px"
  tile:
    backgroundColor: "{colors.glass-light}"
    textColor: "{colors.text-light}"
    rounded: "{rounded.tile}"
    padding: "14px 16px"
  friend-card:
    backgroundColor: "{colors.lime}"
    textColor: "{colors.ink}"
    rounded: "{rounded.card}"
    padding: "11px 14px"
  field:
    textColor: "{colors.text-light}"
    rounded: "{rounded.control}"
    padding: "0 12px"
    height: "40px"
---

# Design System: TokenShare

## Overview

**Creative North Star: "The Lit Board"**

TokenShare is one board you check in a few seconds. It is made of liquid glass over a picture of who shares with you: one band of color for you and one for each friend, wider the more they have used. A new install has only your orange, and the window fills with color as friends join. Whoever is running something right now floods a whole tile with theirs.

The board is dense and the numbers are large. Glass is the only surface. It bends, splits and lights what is behind it, and it takes on just enough tint to keep text readable. The window follows the operating system's light or dark setting, and both are finished themes.

The look replaced a tabbed admin panel of forms and lists in emerald on near-black, and then a version with solid tiles. Cartoon styling and flat minimal layouts were tried and turned down.

**Key Characteristics:**

- One board, no tabs. Share, Redeem and Settings open as sheets over it.
- Color identifies a person, never a status.
- Glass everywhere, over color that means something.
- Oversized, tight, tabular numbers.
- Quantity is drawn as countable bars.

## Colors

Clear glass over seven saturated friend colors, plus an orange reserved for you.

### Primary

- **You Orange** (`you` to `you-end`): your own quota, your ledger row, your reset, your band in the backdrop. Never given to a friend.

### Secondary

- **Friend colors** (lime, sky, lilac, coral, yellow, teal, pink): each has a second stop for gradients. A friend keeps the color they were first given on this computer.
- **Ink** (`ink`): all text and bars on any friend color, in both themes.

### Neutral

- **Ground**: what shows where no band reaches.
- **Glass**: the tint, white in light and near-black in dark. Its strength is worked out, not fixed.
- **Text and Muted**: main and supporting text. Quiet fills and unfilled bars are the text color at 8 to 17%, so they pick up whatever is behind the glass.
- **Danger** (`danger`): the confirm button for revoking or removing, and the icon beside an error.

### Named Rules

**The One Person, One Color Rule.** A color means a person, in the backdrop too. Status is written in words.

**The Ink on Color Rule.** Text on a friend color is always ink, never white and never gray.

## Typography

**Font:** Roboto Flex, self-hosted, falling back to the system sans.

One family does everything, and three of its axes earn it the place. Optical size opens up small labels and tightens large figures. Width sets the figures at 96%. Grade thickens strokes on dark glass without making a word any wider, so nothing moves when the theme or the background changes. Figures are tabular throughout.

### Hierarchy

Nine sizes and three weights (400, 500, 600). Every size is a token in `src/index.css`.

- **Display** (600, 64px, tracking -0.03em): one number per tile, for quota left and live amount left. Shrinks to fit long amounts.
- **Figure** (600, 34px, or 44px in a tall window): totals and gauges.
- **Hero** (600, 28px): first-run headings.
- **Title** (600, 22px): sheet titles.
- **Lead** (600, 16px): sheet sections, the app name, amounts on cards.
- **Read** (400, 14px): text in sheets.
- **Body** (400 or 500, 13px): everything on the board. The number under a tile name outranks it on purpose.
- **Caption** (500, 12px): segment buttons and axis captions.

## Layout

The board is a fixed grid with 10px gaps. From 900px wide it has four columns and three rows: quota spans two columns, the friend cards and live tile each span two rows, and the ledger and borrowed tiles share the bottom. Below 900px it becomes three columns and four rows and scrolls under the top bar. The minimum window is 780 by 540. Content stops growing at 1440px wide.

Tiles use 14px by 16px padding, which keeps text off the curved edge. Sheets use 24px.

## Elevation & Depth

Depth comes from the glass itself. Every pane is the same material at a different thickness, built from bottom to top as lens, frost and light.

### The material

- **Lens.** The outer 12 to 20px of a pane is a curved edge. Each point follows one ray through it by Snell's law at an index of 1.5, so the edge pulls in what is beside it.
- **Dispersion.** Red bends 14% less than green and blue 14% more, which leaves a thin color fringe where the edge is steep.
- **Light.** The rim is brightest at two corners and wherever the pointer is near. The pointer is the lamp.
- **Frost.** The flat part is blurred, with 18% more saturation. The frost fades out where the lens begins.
- **Tint.** The least that keeps muted text at 4.5:1 over the exact colors behind that pane.
- **Drops.** Controls in the top bar share one body of glass. Pointing at one makes it swell until it runs into its neighbors. The marker in a segment stretches between choices the same way. Both outlines are a smooth union of distance fields.
- **Gel.** Anything pressed swells a few pixels, follows the pointer slightly, and settles on a damped spring.
- **Scroll edge.** The board dissolves under the top bar through three layers of increasing blur. Lists and sheets fade at whichever end has more.

**Shadow Vocabulary**

- **Fall**: under tiles, soft and mostly hidden.
- **Lift**: `0 -6px 14px -9px #0006` in light, `0 -9px 22px -10px #000b` in dark. Between stacked cards.
- **Sheet**: `0 24px 60px -20px #0009`. Under sheets only.

### Named Rules

**The Readable Glass Rule.** Glass is as clear as its text allows and no clearer. Never set a tint by eye on a pane that carries muted text.

**The Still Picture Rule.** A tile only ever covers the backdrop, so its refraction is drawn once into a canvas (`src/lib/pane.ts`). Live backdrop filters are for glass over moving content: the bar, sheets, the card panel, the live reset panel and the quota marker. Adding one over a tile-sized area costs frames.

**The Quiet When Still Rule.** Nothing animates unless something changed or the pointer moved.

**Fallbacks.** macOS and Linux bend light on tiles and use frost alone elsewhere. Reduced transparency and high contrast turn glass solid. Reduced motion removes the springs and drops.

## Shapes

Corners step down with size: sheets 28px, tiles 20px, cards 15px, controls 12px, small parts 9px, bars 3px. Everything is a rounded rectangle, and avatars are rounded squares rather than circles. Quantities are rows of upright bars or a fan of ticks, so they read as amounts you could count.

## Components

### Top bar

Floating glass with no strip behind it. The name is one drop and the controls are another group. "Share with a friend" stands apart as the one solid button. Text turns dark or light to suit what scrolls underneath.

### Buttons

Compact and quiet, with one loud one. Default buttons are a faint fill with a lit rim. **Solid** inverts text and background, and the top bar has exactly one. **Danger** appears only as the final confirm step. Hover deepens the fill, press gives like gel, focus is a 2px outline in the text color, and disabled drops to 60% opacity.

### Tiles

A pane with its name at the top left and at most one control at the top right. Empty tiles keep their shape with ghost bars or rows, plus one sentence saying what will appear.

### Friend card stack

The signature component. One card of colored glass per friend, stacked with names and amounts showing. Clicking a card brings it to the front, and its details and actions sit in the clear panel below.

### Quota strip

Fifty bars for the lender's own plan. Short gray bars are kept back, tall orange ones are open to friends, and the rest are empty. The marker is a small magnifier with no frost, so the bars under it bend and enlarge, and it stretches when it moves. It shows a grip only when the number is typed in by hand and can be dragged. The tile always says where the number came from.

### Segments and options

Segments are small switches inside tiles. Options are larger choice buttons inside sheets. A solid marker flows to the picked one, and its text inverts.

### Fields

40px tall with a one-pixel border at 22% of the text color. Errors turn the border to danger and put the problem and the fix in words below.

### Sheets

Thick glass over a lightly dimmed board, 620px wide or 430px for short questions. A sheet grows into place on a spring, and its edge starts to bend once it lands. Escape closes it and focus returns to where it was.

## Do's and Don'ts

### Do:

- **Do** give a friend the same color in every tile and sheet.
- **Do** put `<Glass>` first inside a surface that needs it, and give that surface `isolation: isolate`.
- **Do** say where a number came from when it could be mistaken for a measured one.
- **Do** show "?" for a value the app does not know.
- **Do** say what will happen before an action cuts a friend off.
- **Do** keep teasing in the squad ledger, and plain words everywhere else.
- **Do** show a tool's state in words beside its name, with the fix underneath when something is wrong.
- **Do** put network details behind "Technical details" or "Connection details".

### Don't:

- **Don't** use a friend color for success, warning or error, or in the backdrop for someone who isn't there.
- **Don't** put `opacity`, `filter` or `clip-path` on an element around live glass. It would have nothing left to bend.
- **Don't** add a second solid button to the top bar.
- **Don't** show a grip or slider on a value the user cannot change.
- **Don't** put white or gray text on a friend color.
