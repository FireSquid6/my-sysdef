# Herdr visual design spec

How to make another app look like our Herdr desktop app (the `tty` layout with
the `tokyonight-night` theme). This document is self-contained: you don't need
the Herdr source to follow it.

Values come from the layout, theme and mod source, checked against renders of
Herdr 0.1.21 on 2026-12-30. The images in [`herdr-design/`](herdr-design/) are
1840×1120 captures at 1.3× zoom with opaque backgrounds. All project content in
them is sample data.

![Main window](herdr-design/main.png)

## 1. The look in brief

A keyboard-first terminal workspace. It reads like a well-made TUI drawn with
GUI precision.

1. **One typeface.** JetBrains Mono for everything, in a narrow band of sizes.
2. **Flat and square.** Radius 0, no gradients. Depth comes from small steps in
   background color and 1px lines, not shadows.
3. **Dark blue-black base, quiet text, few accents.** Most of the screen is
   `chrome`, `background`, `foreground`, `muted` and `dim`.
4. **Color carries meaning.** Yellow is working, green is done, blue is idle, red
   needs the person. Never use these four as decoration.
5. **One loud element.** The active tab, the focused pane header and the frame
   around the work area are solid fills of the current context's color, with
   dark ink on top. Everything else stays quiet.
6. **Dense rows.** 26–36px high, one line each, truncated instead of wrapped.

Avoid: cards, pill shapes, drop shadows, tinted glows, large headings, empty
hero space, colored icons for decoration, animated transitions, and a second
font.

## 2. Units and zoom

**Every size here is a design pixel at zoom 1.** The live app runs at zoom
**1.3**, which scales text, spacing, rows and icons together. To match what is
on screen, multiply by 1.3: a 36px bar is about 47 physical px, 13px text is
about 17px. 1px lines stay 1px; the 2px frame rounds to 3px.

Build at zoom 1 and apply one global scale. Don't mix scaled and unscaled
numbers. If you skip the scale the result looks right but noticeably smaller
than Herdr.

## 3. Color tokens

```css
:root {
  color-scheme: dark;

  /* Surfaces, darkest to lightest */
  --chrome:     #16161e; /* sidebar, tab bar, status bar, unfocused pane header */
  --canvas:     #16161e; /* window base, gaps between panes */
  --background: #1a1b26; /* terminal/content area, input fields */
  --surface:    #1a1b26; /* filled grid cells, peek title bar */
  --popover:    #1f2335; /* menus, dialogs */
  --raised:     #24283b; /* secondary buttons, table header */
  --hover:      #292e42; /* hovered row or button */
  --selected:   #283457; /* selected row */
  --border:     #292e42; /* every divider and default outline */
  --input:      #1a1b26; /* secondary button outline, tree lines */

  /* Text */
  --foreground: #c0caf5; /* primary */
  --muted:      #999a9f; /* secondary; deliberately neutral grey, not blue */
  --dim:        #565f89; /* section labels, hints, timestamps, resting icons */

  /* Accent and primary button */
  --accent:            #7aa2f7;
  --accent-foreground: #1a1b26;
  --solid:             #eeeeef; /* primary button fill */
  --solid-foreground:  #13131b;
  --ink:               #16161e; /* text on any context-color fill */

  /* Status */
  --working: #e0af68;
  --done:    #9ece6a;
  --idle:    #7aa2f7;
  --blocked: #f7768e; /* also errors */
  --several: #bb9af7; /* more than one agent, none blocked */

  /* Terminal/editor */
  --selection: #283457;
  --cursor:    #c0caf5;
  --scrim:     rgb(0 0 0 / 35%);
}
```

ANSI 0–15:

| | black | red | green | yellow | blue | magenta | cyan | white |
|---|---|---|---|---|---|---|---|---|
| normal | `#15161e` | `#f7768e` | `#9ece6a` | `#e0af68` | `#7aa2f7` | `#bb9af7` | `#7dcfff` | `#a9b1d6` |
| bright | `#414868` | `#f7768e` | `#9ece6a` | `#e0af68` | `#7aa2f7` | `#bb9af7` | `#7dcfff` | `#c0caf5` |

### Context color

Each machine has a fixed color. The machine you are looking at recolors the
active tab, the line under the tab bar, the 2px frame around the work area, the
focused pane header and the first part of the location text.

| Machine | Color |
|---|---|
| Laptop | `#bb9af7` |
| Desktop | `#7aa2f7` |
| Mac mini | `#ff7ac6` |
| Minibox One | `#2ac3a2` |

On these fills use `--ink`: full strength for the label, 70% (`#16161eb3`) for
numbers, paths and close icons, 15% (`#16161e26`) for a hovered button. An app
without machines should pick **one** context color, `--accent` by default, and
use it in all of those places. With no context color, Herdr falls back to
`--selected` with `--foreground` text for the active tab.

### Project marks

Square letter tiles use a separate set, assigned to the least-used color and
then kept: `#22a99a`, `#e3814f`, `#5b8def`, `#8b7cf6`, `#3fae6a`, `#d9649a`. The
letter is `#ffffff`. Use these only for identity marks, never for status.

### Contrast

On `--chrome`: `--foreground` 11.1:1, `--muted` 6.4:1, `--blocked` 6.8:1,
`--dim` 2.9:1. `--ink` is at least 7:1 on every machine color. `--dim` fails
WCAG AA for text, so use it only for information that is repeated or optional.
Use `--muted` for anything a person must read.

### Transparency

The current config is partly see-through:

- `--chrome` surfaces are opaque.
- The window base and the gaps between panes are fully transparent.
- Terminal areas paint `#1a1b26` at 50% over the wallpaper.
- `--background` itself has zero alpha, so inputs show the `--popover` behind
  them.
- Text is never faded.

If the new app can have a transparent window, copy that. Otherwise use the
opaque tokens above, which is what the images show. Never fade the whole window.

## 4. Typography

`font-family: "JetBrains Mono", ui-monospace, monospace`, ligatures off. JetBrains
Mono is free under the OFL.

| Use | Size | Color |
|---|---|---|
| Full-screen title ("Home") | 21 | foreground |
| Large dialog title (Settings, Help, Open project) | 16 | foreground |
| Dialog title | 15 | foreground |
| Terminal/content text | 14 | foreground |
| App name | 13.5 | foreground |
| Sidebar rows, dialog body, search rows | 13 | foreground |
| Tabs, menu items, input text | 12.8 | see component |
| Pane header, help rows, confirm buttons | 12 | see component |
| Status bar | 11.8 | muted |
| Section labels, field labels | 11.5 | dim |
| Counts, times, shortcuts, location, group labels | 11 | muted or dim |
| Letter tile, "Needs you" | 10.5 | see component |

- **Weight:** the source asks for semibold titles, but the app renders them at
  about regular weight. Use **400** throughout and separate levels with size and
  color. Bold headings are an easy way to get the look wrong. Bold inside
  terminal output stays 700.
- **Case:** sentence case. Settings page headings are the only uppercase labels.
- **Truncation:** one line with an ellipsis and a tooltip with the full text.
  Don't wrap rows.
- **Text glyphs in use:** `>_` (brand), `+`, `·` (separator), `…`, `└─ ├─`
  (tree), `↑ ↓` (ahead/behind), `»` (expand).

## 5. Shape, spacing, lines

- **Radius:** 0. Idle and done dots are circles. See
  [the rounded exceptions](#rounded-exceptions).
- **Lines:** 1px `--border`. Lists use a line between groups, not between rows.
- **Shadow:** none.
- **Spacing in use:** 2, 3, 4, 5, 6, 8, 9, 10, 12, 14, 16, 18. Icon to label is
  6–10; bar side padding is 10–14; dialog padding is 16–18; menu padding is 5.
- **Row heights:** 26 compact/sub-row, 27 group, 29 tab, 30 agent, 31 menu,
  32 grid or go-to row, 34 folder, 36 search result and input, 42 command.

## 6. Window layout

```
┌───────────────┬──────────────────────────────────────────────┐
│ brand      36 │ tab bar                                   36 │
├───────────────┼══════════════ context color, 2 ══════════════┤
│ Spaces        ║ pane header 26       │ pane header 26        ║
│ (flex 1)      ║                      │                       ║
├───────────────║ content              │ content               ║
│ Agents        ║ padding 8 / 10       │                       ║
│ (flex 1)      ║                      2px gap                 ║
├───────────────╚══════════════ context color, 2 ══════════════╝
│ footer     69 │ status bar                                24 │
└───────────────┴──────────────────────────────────────────────┘
      268                          rest of the window
```

- No system title bar. The brand row and tab bar drag the window.
- The sidebar is 268 wide, on the left, with a 1px right border. It collapses to
  a 44 rail and isn't drag-resizable. Its two lists share the height equally,
  are at least 90 high, and scroll separately.
- The 2px frame surrounds only the work area. Panes have no outline of their own.
- Content padding is 8 top/bottom and 10 left/right.
- With nothing open, center "No space open" (16, foreground) above one hint line
  (13, muted), at most 420 wide.

## 7. Components

### Brand row
Height 36, padding left 14 and right 10, gap 8. `>_` in accent, then
`herdr / tty` in foreground. Use the pattern `>_ appname / section`.

### Sidebar section header
Spaces: height 31, padding left 16 and right 10, label 11.5 dim, with a 26×26
icon button (14px plus) on the right. Agents: height 41 with 14 above and 5
below, a 1px line on top, and a sort icon on the right.

### Project row
List side padding 8. A project is two lines sharing one background, which is
`--selected` when active:

1. Height 26, padding 4, gap 5: an 18×18 letter tile, the name (13), optional
   `↑n` green and `↓n` red (10), then a count such as `1/3` (11, muted) and an
   18px robot icon in a 22px box.
2. Indent 44: one 23×23 button per machine, gap 3, with a 17px icon colored by
   status. The current one has a 1px accent outline. Offline machines are dim
   with a diagonal slash.

Projects are separated by 3px, a 1px line, then 3px. Worktrees sit underneath
with `├─`/`└─`, a 15px branch icon, and their machine row indented 24.

### Agent row
Group header (27, name plus count), then a machine label (22, 17px icon and 11px
text in the status color), then agents:

- Height 30, padding left 22 and right 8, gap 6.
- A 19px program icon in a 22px box; the name, foreground or muted when idle;
  the time since the last change (11, dim, `<1m`, `5m`, `2h`, `3d`); the status
  mark.
- Focused: `--selected`. Hover: `--hover`, and the time is replaced by 13px pin
  and unread buttons.
- Child rows: height 26, padding left 39, 12.5px muted text, 1.5px tree lines.

### Status marks

| State | Mark |
|---|---|
| Working | 15px ring spinner, `--working`, one turn per 900ms |
| Done | 8px filled circle, `--done` |
| Idle | 8px circle with a 1.5px outline, `--idle` |
| Needs you | The words "Needs you", 10.5, `--blocked`; `!` when space is tight |

Tabs and pane headers use a 12px spinner and small **square** marks (6 or 7px).
When a mark sits on the context color, the spinner uses `--ink`, and a square
gets a 3px `--ink` backing. Always pair color with shape, text or a tooltip.

For a group, show the most urgent state: any blocked is red, otherwise more than
one agent is `--several`, otherwise that agent's own color.

### Tab bar
Height 36, side padding 10, gap 3, tabs aligned to the bottom. The bottom line is
2px in the context color.

- New button: 26×26 `+`, dim; hover gives `--hover` and foreground.
- Tab: height 29, padding 10, gap 7, 12.8px. Text is `1:` then the name, at most
  170 wide.
- Inactive: `--chrome`, name muted, number dim. Hover: `--hover`, foreground.
- Active: solid context color, `--ink` text, number and 12px close icon at 70%.
  Only the active tab shows a close icon.
- Right side: location, 11px, at most 245 wide, as `machine/project:branch`.
  The machine is in the context color, the rest muted.

### Pane header
Height 26, padding 10, gap 8, 12px. Contents: 14px program icon, name, folder
path (dim), status mark.

- Focused, or the only pane: solid context color, `--ink` text, path at 70%.
- Unfocused: `--chrome`, name in the context color, 1px bottom line.
- On hover, 14px split, zoom and close buttons appear on the right (padding 3).

### Footer and status bar
Footer: height 69, 1px top line, side padding 8, 4 above. Its row is 28 high with
a 14px icon, gap 9, 13px muted text.

Status bar: height 24, 1px top line, side padding 14, gap 16, 11.8px muted text
with 13px icons. Left: machine, branch, agent count, then `· 1 needs you` in red
when relevant. Right: "Commands" in dim.

### Collapsed rail
![Rail](herdr-design/rail.png)

44 wide. Spaces show the letter tile and count. Agents show a number and status
mark in 26px rows. A `»` button expands it. The footer shows only its icon, 32
wide. Labels move to tooltips.

### Menus
![New menu](herdr-design/new-menu.png)
![Context menu](herdr-design/context-menu.png)

`--popover`, 1px `--border`, padding 5, 12.8px text, no scrim. Items are 31 high,
padding 8–9, with a 14px icon, gap 9–10, then the label. The keyboard selection is
`--selected`; hover is `--hover`. A 1px line with 4–5px above and below separates
destructive or unrelated items. Group labels are 11px dim. Unavailable items are
dim with a right-aligned note. Widths: 200 context, 250 new. Menus stay 8px
inside the window edge.

### Dialogs
A 35% black scrim over everything, dialog centered, `--popover` with a 1px
`--border`, padding 16–18, gap 10–12. No entrance animation. Clicking the scrim
or pressing Escape closes it.

| Dialog | Size |
|---|---|
| Confirm, rename | 380 wide, height by content |
| Pane commands | 360 × 380 |
| Workspace search | 640 × 420 |
| Command palette | 640 × 520 |
| Open project | 560 × 540 |
| Settings | 1000 × 620 |
| Help | 82% × 80% of the window |
| Quick terminal | 75% × 60% |
| Tool popup | 75% × 70% |

### Search dialogs
![Command palette](herdr-design/command-palette.png)

Title, 36px input, then results filling the rest. Command rows are 42 high,
padding 10, gap 10: a 14px check column in accent, the title, and the shortcut on
the right (11, dim). The first result is always selected in `--selected`. The
empty state is one dim line, such as "No matching commands".

![Open project](herdr-design/open-project.png)

Prefer the Open project version of the input, with a visible 1px accent outline,
over the palette's borderless one. Its footer hint is 11px dim:
`3 directories · Tab Complete · Enter Open path`.

### Inputs and buttons
![Rename dialog](herdr-design/rename-dialog.png)

- **Input:** height 36, padding 10, `--background`, 12.8px text, 1px outline:
  `--accent` focused, `--input` otherwise. Field label above: 11.5 dim, 7 below
  it. Hint below: 11.5 dim, 6 above it. Selected text uses `--selection`.
- **Primary button:** height 32, padding 14, `--solid` fill, `--solid-foreground`
  text, 12–12.5px. It is off-white, **not** accent blue. One per dialog.
- **Secondary button:** the same size, `--raised` fill, `--input` outline,
  foreground text.
- Hover is 88% opacity. Buttons align right with an 8px gap: Cancel, then the
  primary action.
- **Icon button:** 26×26, dim; hover gives `--hover` and foreground.

### Table/grid
![Home](herdr-design/home.png)

Header 34 high on `--raised`. Rows 32 high with alternating `--chrome` and
`--popover`; filled cells use `--surface`. Cells have padding 10 and a 1px right
line. The selected cell is `--selected` with a 1px accent outline. The first
column is at most 180 wide. A muted key hint sits below the grid.

### Settings form
![Settings](herdr-design/settings.png)

Navigation is 190 wide with a 1px right line; the page has 28 side padding. Each
setting is a row with 12 above and below and a 1px line under it: title (14) and
description (12.5, dim, 18 line height) on the left, control on the right.
Toggles are 36×20 with a 16px knob, accent when on and `--hover` when off.

### Terminal popup
![Quick terminal](herdr-design/quick-terminal.png)

A 32px title bar on `--chrome` with padding 10 and a 1px bottom line, then the
terminal. The quick terminal's outline uses the machine color.

### Scrollbars
- **Lists:** always visible when content overflows. Transparent track, square
  6px thumb with a 4px inset, at least 48 long, translucent foreground.
- **Terminal:** a 4px rounded thumb in `--muted` on a 1px track at 35%.

### Notifications
Herdr sends desktop notifications instead of drawing toasts. The desktop shows
them on `#1a1b26` with a 1px `#414868` outline, radius 10, padding 16, a bold
`#bb9af7` title and `#a9b1d6` body.

### Rounded exceptions

Some live screens come from Herdr's stock UI and are still rounded: Settings
(8 frame, 7 controls), the palette and search frames (8), and the rename and
confirm dialogs (8 frame and buttons, 9 input). They are leftovers, not part of
the style. **Make these square in the new app** unless you need a pixel match of
those exact screens. The arcade games have their own pixel-art style; ignore
them.

## 8. Icons

Line icons in `currentColor`, no fill, round caps and joins. The base set is
[Lucide](https://lucide.dev) (24×24, stroke 2): `plus`, `x`, `settings`,
`search`, `check`, `chevron-right`, `chevron-down`, `pin`, `pin-off`, `layers`,
`clock`, `terminal`, `square-pen`, `git-branch`. Sizes: 11 chevrons, 12–13
inline, 14 buttons and menus, 15 branch, 17–18 machine and robot, 19 program.
Program logos may keep their own colors; everything else takes its color from
text or status.

Custom icons:

```html
<!-- spinner: rotate 360deg, 900ms, linear, infinite -->
<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"><circle cx="12" cy="12" r="9.4" stroke-opacity="0.24"/><path d="M12 2.6a9.4 9.4 0 0 1 9.4 9.4"/></svg>
<!-- robot (agents) -->
<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="7" width="16" height="13" rx="3"/><path d="M12 7V3m-2 0h4M2 12v3m20-3v3M9 12v1m6-1v1m-5 3h4"/></svg>
<!-- branch -->
<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="5.5" r="2"/><circle cx="6" cy="18.5" r="2"/><circle cx="18" cy="7.5" r="2"/><path d="M6 7.5v9M18 9.5c0 4.5-6.5 3.5-11 7.5"/></svg>
<!-- desktop -->
<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2.5"/><path d="M8.5 20h7M12 16v4"/></svg>
<!-- laptop -->
<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 16V7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v9M2 16h20v1a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z"/></svg>
<!-- server -->
<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4" width="17" height="7" rx="2"/><rect x="3.5" y="13" width="17" height="7" rx="2"/></svg>
<!-- close (small) -->
<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>
```

## 9. Interaction

- **Keyboard first.** Every action has a key. Lists take Up/Down and wrap
  around; Enter runs; Escape closes the top layer. Opening a dialog focuses its
  input or list.
- **Hints are text.** Shortcuts appear as plain dim text, not drawn keycaps.
- **States.** Rest, hover (`--hover` plus foreground text), selected
  (`--selected`), focused context (solid fill), unavailable (dim). Changes are
  immediate. The spinner is the only motion; under reduced motion, show it
  still.
- **Secondary actions** appear on row hover or right-click, and must also be
  reachable by keyboard.
- **Focus.** Give any control that can take keyboard focus a 1px accent outline.
- **Copy** is short and literal: "Close space?", "No matches", "Offline".
  Confirm dialogs say exactly what will end: "api-gateway — 2 tabs, 3 terminals".

## 10. Applying it to a different app

| Herdr | Equivalent |
|---|---|
| Space/project | Top-level item: vault, mailbox, repository |
| Agent list | Live or recent activity |
| Tab | Open document or view |
| Pane | Split content area |
| Machine color | Account, environment or workspace color; otherwise accent |
| Working/done/idle/blocked | Running/finished/ready/needs attention |

Keep the shell, density, tokens and focus treatment even when the content
changes. For long-form text use 14px with a line height of about 1.5 on
`--background`, still in JetBrains Mono; that line height is a suggestion, as
Herdr has no such screen. For narrow windows, collapse the sidebar to the rail
first.

### Acceptance check

Compare with `main.png` at the same zoom:

- [ ] JetBrains Mono everywhere, regular weight, no heavy headings
- [ ] Corners square; no shadows or gradients
- [ ] Sidebar 268, top bars 36, pane header 26, status bar 24 (before zoom)
- [ ] Active tab, frame and focused header share one color with dark ink
- [ ] Exactly one focused pane header is filled
- [ ] Yellow, green and red appear only as status (or git ahead/behind)
- [ ] Primary button is off-white, not blue
- [ ] Selected rows are `#283457`; hovered rows are `#292e42`
- [ ] Every screen works without a mouse

## Source of truth

If this document and the app disagree, the app wins. In this repo:
`herdr/layouts/tty.json` (layout), `herdr/themes/tokyonight-night.json` and
`herdr/settings.json` (color, zoom), `herdr/machines.json` (machine colors) and
`herdr/mods/tty-*/main.js` (components).
`docs/desktop-transparency.md` describes older, opaque Herdr settings.
