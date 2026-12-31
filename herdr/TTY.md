# Terminal-style Herdr

The personal `tty` layout uses JetBrains Mono for UI and terminals,
square pane frames, flat numbered tabs, compact padding and Tokyo Night.
The `tty-*` mods are personal clones; shipped mods/layouts are unchanged.
The source project picker can open two plain terminal tabs or the four-tab workspace.

Switch back to the shipped layout with:

```sh
herdr-app do layout.switch --name main
```

Global monospace font settings live in `settings.json`. The sharp pane
frames and compact layout live in `layouts/tty.json`; individual UI
elements live in the `mods/tty-*` clones. TTY shortcuts and entry points open
personal settings and palette clones; the native app-owned dialogs are unchanged.
Clones are not automatically refreshed with upstream mod changes.

## Focus shortcuts

- **Ctrl+Shift+B:** collapse the left sidebar to its narrow rail, or restore its
  previous width. There is no hide-sidebar shortcut.
- **Alt+Shift+F:** open Go To (spaces and tabs).
- **Alt+Shift+Enter:** search workspaces and background children across machines.

The top-left search and collapse buttons are removed; use these shortcuts.
The left footer retains Settings, without the Add machine button; machine setup
remains available through Settings.

## Projects and machines

The Spaces sidebar groups checkouts by Git origin across machines. Linked
worktrees appear under the project by branch, even when their main checkout
isn't open. Main checkouts and each worktree have separate agent badges:
working, done, and needs-attention agents divided by all live agents.

- **Alt+J/K** follows sidebar order: main checkout, its worktrees, then the
  next project. It remembers your preferred machine across fallback stops.
- **Alt+H/L** cycles online machines with an open space in the current project
  or worktree. **Ctrl+Alt+J/K** focuses agents in sidebar order.
- **Alt+arrow keys** move focus between panes.
- A gray plus marks a reachable machine with no workspace; white marks an
  open workspace with no agents. Agent colors are blue (idle), yellow (working),
  green (done), and red (needs attention). Only foreground agents affect
  machine colors and their own place in the Priority view. Multiple foreground
  agents show purple unless one needs attention, in which case red wins.
  Subagents still count toward the badge and show their own status.
  A slash means offline. Click a gray plus to open the project picker there,
  or a machine with several spaces to reveal numbered buttons. Right-click a
  space for its menu.
- The machine icon for the current checkout is boxed. The tab bar shows
  `machine/project:branch` on the right, with the new-tab menu on the left.
- The narrow rail shows project avatars and agent counts without machine icons.

## Command palette

**Ctrl+Shift+P** opens the personal TTY command palette. Search, Up/Down, Enter,
mouse selection and Escape work here. It includes the live native command catalog
(native argument prompts/confirmations still apply), plus **Agents: Priority** and
**Agents: Grouped by project**. The default view groups agents by project and
machine; Priority still sorts by urgency. A checkmark identifies the active
view, stored in the existing shared `agents.sort` preference. **Alt+U** toggles
the focused agent’s completed turn between **Idle** (read) and **Done** (unread)
in Priority view. The envelope next to Pin marks it unread without toggling.
Pinned agents stay in the Pinned section.
This is shared across clients; working agents and agents that need attention
keep their current status. Selecting a view closes the
palette and updates the agents list immediately. Other layouts retain Herdr's
native command palette.

## Settings

**Ctrl+,**, the left-footer Settings button, and Settings in the command palette
open `mods/tty-settings`, a personal clone of Herdr 0.1.15's app-owned settings.
Other layouts retain native Settings. The clone keeps the immediate-write behavior,
font search, machine actions/confirmations, updates, sounds and privacy controls.

- **j/k** or **Down/Up**: move the selection without changing a setting.
- **Enter/Space**: activate the selected section or control.
- **l/Right**: enter a section's controls; **h/Left**: return to the section list.
- **Tab/Shift+Tab**: cycle through sections and controls.
- **gg / G** (or **Home/End**): first / last control in the current list.
- **Ctrl+d/Ctrl+u** or **PageDown/PageUp**: scroll page blocks, including telemetry
  report lines. Selecting an offscreen control also scrolls it into view.
- Font search accepts normal text. **Down/Up** leaves the search field for the
  font list; **/** focuses search again. **Enter** chooses a font.
- **Escape** leaves input editing first, then dismisses a font picker or machine
  edit/confirmation, and finally closes Settings. Outside inputs, **q** also backs out.

Machine rename fields accept normal text; Enter on the selected input re-enters
editing. Removal still requires its separate confirmation, initially selecting
Cancel. No keybinding footer is added to the dialog.

Tests: `node --test herdr/tests/settings-keyboard.test.mjs` and
`herdr-app check "$PWD/herdr/mods/tty-settings"`.

## Centralized keyboard help

Ctrl+Alt+H opens centralized, context-selected help above the current interface.
The existing Ctrl+? / Ctrl+Shift+/ aliases use the same route in TTY. Press the
help shortcut again or Escape to dismiss only help; the underlying pane, input,
menu or game remains alive. Games retain their normal focus-loss pause behavior.
Outside TTY, Ctrl+Alt+H opens the same help mod directly.

General and Terminal are joined by tabs for each custom pane, picker, menu,
dialog and game. `[` and `]` cycle tabs with wraparound, including while the
search field has focus; brackets are reserved and cannot be searched literally.
Click tabs or horizontally scroll the tab strip to reach every interface. Search
filters the selected tab without clearing its query on tab changes; the result
area scrolls independently. Global/layout/mod bindings are merged by specificity,
and displayed with their applicable section. Inline shortcut-only labels have
been removed; action labels, safety warnings and editable Tetris binding values
remain. The status-bar palette action is simply **Commands**.

Context uses explicit overlay lifetimes, live pane focus handles and input
focus/blur notifications. Focus handles are sampled every 80 ms because this API
has no focus-change subscription for handles.
Unknown/native interfaces fall back to General or Terminal. Help uses the current
Tokyo Night theme colors and a window-relative centered dialog.

Tetris publishes its effective controls from the same binding table used by the
game, so changes appear in help without a duplicate defaults table. Before its
first launch, the Tetris tab asks you to open the game once to load these rows.
Ctrl+Alt+H is reserved from binding capture.

Implementation note: Herdr rejects imports (including symlinks) outside a mod's
own directory. `mods/tty-help/context.js` is therefore mirrored as local
`help-context.js` modules in participating personal mods. Keep these identical;
`node --test tests/help.test.mjs` checks synchronization and context dispatch.
No shipped or app-generated files are involved.

## Terminal tool popups

- **Alt+F:** Yazi (files).
- **Alt+C:** Lazygit (changes).
- **Alt+R:** gh-dash (GitHub dashboard).
- **Alt+Enter:** return to the last terminal in this tab, or another tab if needed.

Tools run on the active workspace's machine, in the focused terminal's directory
when available, otherwise in the workspace folder. Exiting a tool automatically
closes its popup; the **Close** button stops a running tool. The Nix profile provides
all three programs. On other machines, install the tools there before opening a
popup, and run `gh auth login` to use gh-dash.

## Arcade

Ctrl+Alt+T opens the arcade menu in any layout (replacing the direct Tetris
shortcut). Choose Tetris, Minesweeper,
Solitaire, 2048, Breakout, or **Solitaire Collection** with a click, 1–6, or j/k /
arrow keys followed by Enter. Escape closes the menu. Each game has an Arcade button to return to the
chooser, and saves its progress when closed.

The entire arcade has a fixed, independent retro palette rather than inheriting
the TTY theme: a block-pixel marquee and game sprites, beveled Tetris blocks,
raised mine tiles and pixel flags/mines, and pixel-suit playing cards with
patterned backs, numbered 2048 tiles, and colorful Breakout bricks. Theme changes
to the workspace do not recolor these games. All six entries fit the original
480×340 launcher; games are modal overlays, never permanent sidebar panels.

### Solitaire Collection

Entry **6** opens a separate eight-game chooser (click, 1–8, or j/k + Enter):

1. Shenzhen Solitaire — three suits, dragons, flower and foundations.
2. Sigmar's Garden — free hex-marble pairs and ordered metal collection.
3. Proletariat's Patience — distinct worker and royalty builds.
4. Kabufuda Solitaire — matching groups, permanent seals and upper-cell unlocks.
5. Cluj Solitaire — descending runs, explicitly labeled cheating and recovery.
6. Cribbage Solitaire — four-column pegging, forced count resets and suffix scoring.
7. Sawayama Solitaire — persistent draw-three waste, no recycle and a late reserve.
8. Fortune's Foundation — tarot builds, two major fronts and a shared parked slot.

Cards use original block-pixel suits, dragons, tarot and alchemy glyphs on the
same cream/navy/cyan arcade palette. Sigmar uses explicit axial board coordinates;
card games show reserves/foundations above the tableau. Scroll the board when a
large layout extends beyond its viewport. Pile headers show counts; auxiliary
piles display only their exposed card. No publisher art, music or logos are used.

Click a source card, then a green-highlighted destination. Ambiguous moves and
special actions (collect dragons, cheat, draw stock, remove gold) are explicit in
the **Legal moves** list. Clicking a source again or pressing Backspace clears
selection. The legal-move list is also a complete keyboard interface: j/k or
Up/Down selects, Enter/Space executes. A listed move is legal, not a promise it
preserves solvability. Both selection orders work for Sigmar pairs.

- **u / y:** undo / redo the entire player action including automatic effects.
  Fortune instead uses the documented single-use previous-action mirror:
  no second consecutive undo and no redo. A new accepted action refreshes it.
- **r, then y/n:** restart the exact original deal / cancel.
- **n, then y/n:** discard progress for a new seed / cancel.
- **d** or Kabufuda's difficulty button cycles Easy → Normal → Hard → Expert; confirm
  before replacing the deal. New Deal preserves the current difficulty.
- **b:** save and return to the collection chooser.
- **? / F1:** game instructions and explicitly named fidelity policies.
- **Escape:** cancel a pending confirmation, otherwise save and close.
- **Ctrl+Alt+H:** centralized controls help without ending the deal.

Each game saves independently under `zachtronics.<game>`. Saves include the actual
initial board, engine policies, ordered commands, current state and undo cursor;
restore validates inventory and replays commands, rather than reshuffling from a
seed. Invalid/incompatible saves are rejected visibly. Changes save immediately,
as well as through the normal close hook; cursor/selection is not rule state.

These are functional reconstructions of the supplied design specs, not commercial
seed/RNG or UI parity. Most games use unfiltered shuffled deals and do **not**
promise solvability. Sigmar alone accepts generated boards with a complete legal
solution witness; bounded generation failure is surfaced rather than returning
an uncertified board. Named defaults cover the source documents' unresolved
policies; optional variants are not all exposed by the UI. Cribbage consumes the
whole deck (61+ wins); no invented hands or rounds. Fortune defaults to automatic
fixed-point collection, tableau-only reserve exit and single-card moves. See
[design documents](../docs/zachtronics-solitaire/README.md) for evidence and limits.

Checks: `node --test herdr/tests/zach-*.test.mjs` (from repository root), plus
`herdr-app check "$PWD/herdr/mods/tty-zachtronics"`.

### Tetris

Choose Tetris from the arcade menu. Escape always closes it
and pauses/saves the game. Reopening restores the board paused; press p (or your
configured pause key) to resume. Closing through the shortcut, hot reload, and
normal app quit use the same pause/save hook. The timer is cancelled on close;
held keys never carry across reopening. Best score and controls also persist.

Default controls (arrow-key alternatives are available):

- h/l: move left/right; j: soft drop; k: clockwise rotation; z: counterclockwise.
- Space: hard drop; c: hold/swap; p: pause/resume.
- r: new game, followed by y to confirm or n to cancel (remains paused).
- s or F2: Settings. F2 is an unchangeable recovery shortcut.

In Settings, j/k or Ctrl+Tab selects a row; Enter captures a new key/chord.
Backspace restores the selected default; d restores all defaults; q/F2 returns
to the paused game. Conflicting/reserved bindings are rejected. The starting
level row uses h/l (levels 1–15) and applies to the next new game. Settings save
automatically to namespaced Herdr shared state (`tetris.settings` and
`tetris.startLevel`), rather than assuming custom app-settings keys are supported.
The launch shortcut itself can be changed in `keys.json`.

This is an original Guideline-style single-player Marathon implementation,
using https://tetris.wiki/Tetris_Guideline as a reference: 10×20 visible cells
plus 20 hidden rows, SRS kicks, seven-bag randomization, five-piece preview,
hold, ghost, 500 ms lock delay with at most 15 move resets, Worlds-style gravity,
20× soft drop, level progression every 10 lines, T-spins/minis, back-to-back,
combos, and perfect-clear scoring. Movement repeats after 167 ms at 33 ms
intervals. Standard piece colors use bright arcade tones and beveled pixel tiles. Logos,
music, multiplayer/garbage, Sprint, and Ultra are not included; this is not a
claim of complete official Guideline compliance.

Checks: `node --test tests/tetris-*.test.mjs` and
`herdr-app check /home/firesquid/sysdef/herdr/mods/tty-tetris`.

### Minesweeper

The default board is 9×9 with ten mines. New-game setup lets you choose a
square board from 5×5 to 16×16 and a bomb count from one to all but one cell.
Presets include Beginner (9×9 / 10), Intermediate (12×12 / 24), and Expert
(16×16 / 40). The first revealed square is always safe; empty squares flood-fill
their neighbors. Reveal every safe square to win.

- h/j/k/l or arrows: move the cursor; Enter/Space: reveal; f: toggle a flag.
- Left click reveals a square; right click toggles its flag.
- r / New game: open setup; j/k selects size or bombs, h/l adjusts.
- Setup also has mouse controls and presets. Enter/y starts; n cancels without
  changing your current board. Shrinking the board clamps the bomb count.
- Escape: save and close. Back to arcade saves and returns to the chooser.

Progress, board size, and bomb count are stored locally as `minesweeper.game`.
Existing 9×9 saves remain compatible. A loss shows pixel mines and marks
incorrect flags with a pixel X.

### Solitaire

Draw-one Klondike: build each foundation from Ace to King in one suit. Tableau
stacks descend in alternating colors; only a King can fill an empty column.
Select a face-up card (or stack) and then its destination. Newly exposed cards
turn face up automatically.

- Click the stock to draw; an empty stock recycles the waste.
- h/l or Left/Right: choose a pile; j/k or Down/Up: choose a tableau card.
- Enter/Space: select a card or move the selected card/stack to the current pile.
- d: draw from stock; r: request a new deal, then y/n to confirm/cancel.
- Once stock and waste are empty and every tableau card is face-up, click
  **Autocomplete [A]** or press a to finish the legal foundation moves instantly.
  Autocomplete does not reveal hidden cards or play through the stock for you.
- Escape: save and close. Arcade saves and returns to the chooser.

Progress is stored locally as `solitaire.game`. Complete all four foundations
to win.

### 2048

Slide a 4×4 board to combine matching numbers. Each tile can merge only once per
move, and a new 2 or 4 appears only when the board changes. Reach 2048 to win,
then keep chasing a higher score. Continue acknowledges the milestone without
interrupting play.

- h/j/k/l or arrows: slide left/down/up/right.
- u / Undo: undo the last move, including its spawned tile and score.
- c / Continue: keep playing after reaching 2048.
- r / New game: request a fresh board; y/n confirms/cancels.
- On-screen direction buttons also support mouse play.
- Escape: save and close. Arcade saves and returns to the chooser.

Progress and best score are stored locally as `2048.game` and `2048.best`.

### Breakout

Bounce the ball off your paddle to clear colorful brick walls. You have three
lives; clearing a wall advances to the next level.

- h/l or Left/Right: move the paddle; release the key to stop.
- Space: launch the ball; p: pause/resume.
- r / New game: request a fresh game; y/n confirms/cancels.
- Escape: pause, save and close. Arcade saves and returns to the chooser.

Losing focus pauses the game. Reopening restores saved progress paused so the
ball never starts moving unexpectedly. Progress and best score are stored as
`breakout.game` and `breakout.best`.

Arcade checks: `node --test tests/arcade.test.mjs tests/tetris-*.test.mjs tests/minesweeper*.test.mjs tests/solitaire*.test.mjs tests/2048*.test.mjs tests/breakout*.test.mjs`
from this directory; `herdr-app check` can validate each `mods/tty-*` game.

## Pane and tab shortcuts

Press **Ctrl+Space** to open the pane menu:

| Key | Action |
| --- | --- |
| r / l / u / d | Split right / left / up / down |
| t | New tab |
| [ | Vim mode: move, search and copy (see below) |
| x | Close pane |
| w | Close tab |
| q | Close workspace (Enter confirms; Esc cancels) |
| Esc | Cancel |

After picking a split direction or **New tab**, choose **b** for Browser, **t**
for Terminal, or **s** for Screen. **Backspace** goes back; **Esc** closes the menu. The pane’s
right-click menu offers the same types under **Split right…** and **Split down…**.
The tab bar’s **+** menu opens Browser and Screen in new tabs.

In TTY, the old Ctrl+Shift+O/E/T/W/X shortcuts no longer trigger Herdr actions.
Browser panes use the network of the workspace's machine, so `localhost` is that
machine. A new pane lists its web servers and your recent pages, and keeps one
page until you close it. If another computer has that machine's browser, press
**Move every pane here**. Agents can't use the pages. The machine must be this
computer or a plain SSH route, with the same version of `herdr-browser`. In
Herdr, closing the last tab also closes its workspace.

A Screen pane lists the `adm` desktops, Android emulators and booted iOS simulators on the
workspace's machine and shows the one you pick. It is view-only until you press
**Take control**. The machine needs `herdr-screen`, which sysdef installs, and must
be this computer or a plain SSH route.

## Vim mode

**Ctrl+Space**, then **[** moves around the focused terminal's screen and history
with Vim keys, like tmux copy mode. The program keeps running and gets no keys.
The bar at the bottom right shows the mode, counts and search text.

| Key | Action |
| --- | --- |
| h j k l, arrows | Move |
| w b e | Next word, previous word, end of word |
| 0 ^ $ | Line start, first text, line end |
| gg / G | Oldest history / last text; `20G` goes to row 20 |
| Ctrl+u / Ctrl+d | Half a page up / down |
| f / t + character | To / just before that character in the line |
| / ? then Enter | Search down / up; n / N repeat it / reverse it |
| v / V | Select by character / line; press again to stop selecting |
| y or Enter | Copy to the clipboard and exit |
| q or Esc | Exit; while typing a search or searching, Esc cancels that first |

Counts work with motions and searches (`5j`, `3w`, `2fx`). Lines the terminal
wrapped count as one line, except for j and k. Search is plain text, not a regular
expression, wraps around, and ignores case unless you type a capital. y without a
selection exits and leaves the clipboard alone. Clicking outside the bar, changing
pane or tab, or Ctrl+Space also exits. If you entered at the prompt, the view
returns there; if you had scrolled up, you start and stay in the scrolled view.

Limits:

- No rectangular (Ctrl+v) selection; Herdr has no command for it.
- The cursor is a one-cell selection, so on Linux moving it also replaces the
  primary selection (middle-click paste). The normal clipboard changes only on copy.
- In full-screen programs only the visible screen can be selected.
- Panes only. In the quick terminal, [ shows a notice. Over other terminal popups
  (Yazi, Lazygit, child agents) it acts on the pane underneath. Herdr returns the
  keyboard to a popup's frame, not its terminal, when the Ctrl+Space menu closes.

Implementation notes for `mods/tty-vim`: it is a popup because dialogs dim the
terminal and Herdr windows do not hold the keyboard. It opens far beyond the
window's corner, and Herdr moves it onto the status bar. `run()` is asynchronous,
so the start position is read from the published selection shortly afterwards;
keys typed meanwhile are kept. Herdr moves the selection with its text when old
history is dropped, so before each key the cursor follows the published row.
Searches run in slices to keep the window responsive, and start again if history is
dropped meanwhile.

Tests: `node --test herdr/tests/vim-mode.test.mjs` and
`herdr-app check "$PWD/herdr/mods/tty-vim"`.

## Project picker

In TTY, **Ctrl+O** and **Alt+O** open the same machine picker: **1** Laptop,
**2** Desktop, **3** Mac mini, **4** Minibox One. Choose by number or by click.
Before choosing a machine, press **S** for `~/source/` (default), **W** for
`~/worktrees/`, or **H** for home. The second popup browses that directory on
that machine. Tab enters the highlighted directory; Enter opens the path as
written. Ctrl+Tab changes machine while keeping the chosen root.

Both shortcuts open `term1` and `term2` as plain shells, focusing `term1`.
If that directory is already open on that machine, the picker reuses its
space without changing its tabs. New plain terminal tabs use the first free `termN`.

**Ctrl+Shift+H** opens Home. Move through all cells with **H/J/K/L** or arrows.
Enter on an occupied cell selects the workspace; on an empty online cell it
opens the source or worktree picker for that column, prefilled where possible.

Herdr's tab bar displays local aliases such as `pi-1` or `claude-1` while those
agents are running in default terminal tabs. Slot numbers stay with their tabs
when rearranged. A split with other agents appends `+N` to the first live
agent's alias. When no agent remains, the `termN` name comes back. Custom names
and the underlying Herdr tab names are unchanged.

## Worktree popup

**Alt+W** runs `worktree.ts` in the selected workspace’s folder, on that
workspace’s machine. **Esc** closes the popup and stops the script. On success,
Herdr reuses an existing workspace for the selected checkout or opens it with
`agent`, `editor` (running `nvim`), `term1`, and `term2`. The target machine
needs `worktree.ts` on PATH or in
`$SCRIPTS_DIR`, plus Bun, Git, fzf, `hc`, and Neovim. Existing Git work is not
rolled back on cancellation.

## Quick terminal

Alt+S toggles a terminal popup, starting on this computer in `~`. Ctrl+Tab
switches to the next connected machine, skipping disconnected and temporary
machines, also in its home directory. One Fish
shell per machine is retained when the popup is hidden or switched; reopening
starts with this computer again. Alt+Enter closes it and returns to the main
terminal. Fish must be installed on each chosen machine. A failed switch leaves
the current popup open.

Ctrl+Tab in terminal programs is forwarded through the core. The project
picker uses it to cycle machines, Changes uses it to cycle controls, and Repo
uses it to cycle sections. Shift+Tab is not used for panel navigation.
