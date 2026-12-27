---
name: TokenShare
description: One dense, vivid board where every friend is a color and whoever is live floods a tile.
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
  tile-light: "#ffffff"
  raised-light: "#eeeef1"
  empty-light: "#d3d3d9"
  text-light: "#121214"
  muted-light: "#5c5c66"
  ground-dark: "#070708"
  tile-dark: "#151517"
  raised-dark: "#242427"
  empty-dark: "#333338"
  text-dark: "#f7f7f8"
  muted-dark: "#a4a4ad"
typography:
  display:
    fontFamily: "Geist Variable, system-ui, sans-serif"
    fontSize: "66px"
    fontWeight: 600
    lineHeight: 1
    letterSpacing: "-0.055em"
  headline:
    fontFamily: "Geist Variable, system-ui, sans-serif"
    fontSize: "22px"
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: "-0.035em"
  title:
    fontFamily: "Geist Variable, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 550
    lineHeight: 1.35
  body:
    fontFamily: "Geist Variable, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.35
  label:
    fontFamily: "Geist Variable, system-ui, sans-serif"
    fontSize: "12px"
    fontWeight: 550
    lineHeight: 1.35
rounded:
  bar: "3px"
  control: "10px"
  card: "14px"
  tile: "18px"
  sheet: "24px"
spacing:
  gap: "10px"
  tile-y: "14px"
  tile-x: "16px"
  sheet: "24px"
components:
  button:
    backgroundColor: "{colors.raised-light}"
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
    textColor: "{colors.tile-light}"
    rounded: "{rounded.control}"
    height: "40px"
  tile:
    backgroundColor: "{colors.tile-light}"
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
    rounded: "11px"
    padding: "0 12px"
    height: "40px"
---

# Design System: TokenShare

## Overview

**Creative North Star: "The Lit Board"**

TokenShare is one board you check in a few seconds. The ground and tiles are neutral graphite or cool white, so color only ever means a person. Each friend owns one color everywhere they appear, and whoever is running something right now floods a whole tile with theirs.

The board is dense and the numbers are large. Tiles are solid. Glass appears only where a color passes behind it, so it always has something to show. The window follows the operating system's light or dark setting, and both are finished themes.

The look replaced a tabbed admin panel of forms and lists in emerald on near-black. Cartoon styling, flat minimal layouts and decorative glass were all tried and turned down.

**Key Characteristics:**

- One board, no tabs. Share, Enter a code and Settings open as sheets over it.
- Color identifies a person, never a status.
- Oversized, tight, tabular numbers.
- Solid tiles, with glass in four named places.
- Quantity is drawn as countable bars.

## Colors

Neutral surfaces carry seven saturated friend colors plus an orange reserved for you.

### Primary

- **You Orange** (`you` to `you-end`): your own quota, your ledger row, your reset. Never given to a friend.

### Secondary

- **Friend colors** (lime, sky, lilac, coral, yellow, teal, pink): each has a second stop for gradients. A friend keeps the color they were first given on this computer.
- **Ink** (`ink`): all text and bars on any friend color, in both themes.

### Neutral

- **Ground, Tile, Raised, Empty**: window background, tile fill, quiet button fill, and unfilled bars. Each has a light and a dark value.
- **Text and Muted**: main and supporting text on neutral surfaces.
- **Danger** (`danger`): the confirm button for revoking or removing, and the icon beside an error.

### Named Rules

**The One Person, One Color Rule.** A color means a person. Status is written in words.

**The Ink on Color Rule.** Text on a friend color is always ink, never white and never gray.

## Typography

**Display and Body Font:** Geist Variable, self-hosted, falling back to the system sans.

One family does everything. Contrast comes from size and tight tracking rather than a second face. Figures are tabular throughout.

### Hierarchy

- **Display** (600, 60 to 66px, tracking -0.055em): one number per tile, for quota left and live amount left. Shrinks to fit long amounts.
- **Headline** (600, 22px): sheet titles. The first-run screen uses 28px.
- **Title** (550, 13px): tile names. The number under a tile name outranks it on purpose.
- **Body** (400, 13px; 14px in sheets): everything else.
- **Label** (550, 12px): segment buttons, slab names, axis captions.

## Layout

The board is a grid with 10px gaps that scrolls instead of cramming. The people tile takes the left half at every size. From 900px wide, your quota sits at the top right with the live tile, spend and resets under it, and the ledger runs across the bottom. Below 900px, spend and resets get a row of their own under the people and live tiles. The minimum window is 780 by 540. Content stops growing at 1440px wide.

Tiles use 14px by 16px padding. Sheets use 24px.

## Elevation & Depth

Tiles are nearly flat: a one-pixel top highlight and a faint shadow. Depth comes from glass over color, and from menus and sheets above the board.

**Shadow Vocabulary**

- **Lift**: `0 -6px 14px -9px #0006` in light, `0 -9px 22px -10px #000b` in dark. On the share preview card and the first-run art.
- **Sheet**: `0 24px 60px -20px #0008`. Under sheets only.

### Named Rules

**The Glass Needs Color Rule.** Glass is used for the quota handle, the live reset panel, and sheets. Each has color moving behind it. Anywhere else gets a solid fill. With reduced transparency turned on, all three become solid or lose their blur.

## Shapes

Corners step down with size: sheets 24px, tiles 18px, cards 14px, controls 10px, bars 3px. Everything is a rounded rectangle, and avatars are rounded squares rather than circles. Quantities are rows of upright bars or a fan of ticks, so they read as amounts you could count.

## Components

### Buttons

Compact and quiet, with one loud one. Default buttons use the raised fill. **Solid** inverts text and background, and the top bar has exactly one: "Invite a friend". **Danger** appears only as the final confirm step, and on "Stop this turn", which has no second step because waiting costs money. Hover darkens the fill, press scales to 0.98, focus is a 2px outline in the text color, and disabled drops to 60% opacity.

### Tiles

A solid panel with its name at the top left and at most one control at the top right. Empty tiles keep their shape with ghost bars or rows in the raised fill, plus one sentence saying what will appear.

### People tile

The first row is T3 Code's "Squad" entry, when people share something. It is nobody's, so its avatar has no color; the name of whoever gets the next chat does.

The signature component. One row per person: avatar, name, a Share button, then a line per tool for their own plan (5-hour and weekly left, as numbers), what you get and what they get, with twelve ticks and the percent left in that person's color. A share that isn't running yet says why in words instead of ticks. The whole row opens that person's sheet. "Everyone" is the last row once there are three of you, and people you only swapped codes with sit under "Not in a squad". A share waiting for your answer is a solid card in the sender's color at the top, above everything else, whichever squad it came from.

The title becomes a picker when you are in more than one squad. Less common actions (invite, one-time code, another squad, leave) live in the "…" menu beside it.

### Quota strip

Two rows of fifty bars per plan: the 5-hour limit first and larger, the weekly limit under it. Each says how much is left and when it resets. Orange is yours, striped is promised to friends and not used yet, and the rest is gone.

A tool that can't be measured gets one strip to drag instead. There, short gray bars are kept back and tall orange ones are open to friends. The glass marker sits at the current amount and shows a grip only when the number is typed in by hand and can be dragged. The tile always says where the number came from.

### Segments and options

Segments are small switches inside tiles. Options are larger choice buttons inside sheets. The picked one inverts to text on background.

### First run

Two large cards ask what you want to do, and either or both can be picked. Unpicked they are plain tiles; picked they fill with color. This is the one screen where color doesn't mean a person, because nobody is on it yet. Below them, one row per thing that goal needs, with its state in words and any command to run inside the row. "Set up for me" and "Copy prompt for agent" carry equal weight, so both are solid.

### Help from an agent

Wherever something fails that an agent could fix, "Copy prompt for agent" sits beside the message as a quiet button. Mistakes only the user can correct, such as a mistyped code, don't get one.

### Fields

40px tall with a one-pixel border at 22% of the text color. Errors turn the border to danger and put the problem and the fix in words below.

### Sheets

Glass dialogs over a lightly dimmed board, 620px wide or 430px for short questions. Escape closes them and focus returns to where it was.

### Asking for attention

Cards above the board, in the tile material, with the person's avatar, what it is about in one bold line, why in the next, and the answers on the right. Only for what needs a decision: an unusual turn, someone asking for more, a choice about sharing chats. The words are never cut off. They go away once answered.

### Friends' chats

A wide sheet with the chats on the left, running ones first and in the friend's color, and one chat on the right. The friend's messages sit on their color; the agent's text and steps are plain. A step is one line, opened for its command, changes and output, and failed ones start open. Changes in files use + and −, weight and strike-through, never red and green. A strip in the friend's color at the bottom says what is happening right now. It follows new lines until you scroll up, and then "Latest" brings you back. There is nowhere to type.

## Do's and Don'ts

### Do:

- **Do** give a friend the same color in every tile and sheet.
- **Do** say where a number came from when it could be mistaken for a measured one.
- **Do** show "?" for a value the app does not know.
- **Do** say what will happen before an action cuts a friend off.
- **Do** keep teasing in the squad ledger, and plain words everywhere else.
- **Do** show a tool's state in words beside its name, with the fix underneath when something is wrong.
- **Do** put network details behind "Technical details" or "Connection details".

### Don't:

- **Don't** use a friend color for success, warning or error.
- **Don't** put glass over a plain neutral surface.
- **Don't** add a second solid button to the top bar.
- **Don't** show a grip or slider on a value the user cannot change.
- **Don't** put white or gray text on a friend color.
