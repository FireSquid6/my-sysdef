import { createComputed, createEffect, createState, type Accessor } from "ags";
import { Gdk, Gtk } from "ags/gtk4";
import type Cairo from "cairo";
import { layoutError, monitorTiles, samePositions, snapTile, type Display, type Position, type Tile } from "../scripts/monitor-layout";

function canvasView(tiles: Tile[], width: number, height: number) {
  if (!tiles.length) return { scale: 1, x: 0, y: 0 };
  const left = Math.min(...tiles.map(tile => tile.x));
  const top = Math.min(...tiles.map(tile => tile.y));
  const right = Math.max(...tiles.map(tile => tile.x + tile.width));
  const bottom = Math.max(...tiles.map(tile => tile.y + tile.height));
  const scale = Math.min((width - 44) / (right - left), (height - 44) / (bottom - top));
  return { scale, x: (width - (right + left) * scale) / 2, y: (height - (bottom + top) * scale) / 2 };
}

export function monitorArrangement(displays: Accessor<Display[]>, busy: Accessor<boolean>, apply: (positions: Position[]) => Promise<void>) {
  const current = createComputed(() => monitorTiles(displays()));
  const [draft, setDraft] = createState<Tile[] | null>(null);
  const [selected, setSelected] = createState("");
  const tiles = createComputed(() => draft() ?? current());
  const active = createComputed(() => tiles().find(tile => tile.name === selected()) ?? tiles()[0]);
  const changed = createComputed(() => !samePositions(tiles(), current()));
  const problem = createComputed(() => changed() ? layoutError(current(), tiles()) : "");
  const ready = createComputed(() => changed() && !problem() && !busy());
  let canvas: Gtk.DrawingArea;
  let view: ReturnType<typeof canvasView>;
  let drag: { origin: Tile; view: typeof view; moved: boolean } | null = null;

  function reset() {
    drag = null;
    setDraft(null);
  }
  function pick(direction: number) {
    const options = tiles();
    if (!options.length) return;
    const index = options.indexOf(active());
    setSelected(options[(index + direction + options.length) % options.length].name);
  }
  function move(tile: Tile, x: number, y: number, snap = 0) {
    if (busy() || tiles().length < 2) return;
    const position = { ...tile, x: Math.round(x), y: Math.round(y) };
    const next = snap ? snapTile(position, tiles(), snap) : position;
    setDraft(tiles().map(other => other.name === tile.name ? next : other));
  }
  function nudge(x: number, y: number, step = 16) {
    const tile = active();
    if (tile) move(tile, tile.x + x * step, tile.y + y * step, step === 1 ? 0 : 8);
  }
  function submit() {
    if (!ready()) return;
    void apply(tiles().map(({ name, x, y }) => ({ name, x, y })));
  }
  function key(keyval: number, modifiers: Gdk.ModifierType) {
    const step = modifiers & Gdk.ModifierType.SHIFT_MASK ? 1 : 16;
    switch (keyval) {
      case Gdk.KEY_Left: nudge(-1, 0, step); break;
      case Gdk.KEY_Right: nudge(1, 0, step); break;
      case Gdk.KEY_Up: nudge(0, -1, step); break;
      case Gdk.KEY_Down: nudge(0, 1, step); break;
      case Gdk.KEY_Page_Up: pick(-1); break;
      case Gdk.KEY_Page_Down: pick(1); break;
      case Gdk.KEY_Return:
      case Gdk.KEY_KP_Enter: submit(); break;
      case Gdk.KEY_BackSpace: if (!busy()) reset(); break;
      default: return false;
    }
    return true;
  }
  function draw(_area: Gtk.DrawingArea, cr: Cairo.Context, width: number, height: number) {
    view = drag?.view ?? canvasView(tiles(), width, height);
    const { scale, x, y } = view;
    for (const tile of tiles()) {
      const left = x + tile.x * scale, top = y + tile.y * scale;
      const wide = tile.width * scale, high = tile.height * scale;
      if (wide < 4 || high < 4) continue;
      const focused = tile.name === active()?.name;
      const fill: [number, number, number] = focused ? [0.25, 0.27, 0.42] : [0.14, 0.16, 0.24];
      const edge: [number, number, number] = focused ? [0.74, 0.60, 0.97] : [0.46, 0.50, 0.66];
      cr.rectangle(left + 1, top + 1, wide - 2, high - 2);
      cr.setSourceRGB(...fill);
      cr.fillPreserve();
      cr.setSourceRGB(...edge);
      cr.setLineWidth(2);
      cr.stroke();

      cr.save();
      cr.setSourceRGB(0.75, 0.78, 0.96);
      cr.rectangle(left + 2, top + 2, wide - 4, high - 4);
      cr.clip();
      cr.setFontSize(13);
      const text = cr.textExtents(tile.name);
      const labelX = left + (wide - text.width) / 2 - text.xBearing;
      const labelY = top + (high - text.height) / 2 - text.yBearing;
      cr.moveTo(labelX, labelY);
      cr.showText(tile.name);
      cr.restore();
    }
  }
  function startDrag(_gesture: Gtk.GestureDrag, x: number, y: number) {
    if (!view || busy()) return;
    const logicalX = (x - view.x) / view.scale;
    const logicalY = (y - view.y) / view.scale;
    const tile = [active(), ...tiles()].find(candidate => candidate &&
      logicalX >= candidate.x && logicalX < candidate.x + candidate.width &&
      logicalY >= candidate.y && logicalY < candidate.y + candidate.height);
    if (!tile) return;
    setSelected(tile.name);
    drag = { origin: tile, view, moved: false };
    canvas.grab_focus();
  }
  function updateDrag(_gesture: Gtk.GestureDrag, x: number, y: number) {
    if (!drag || (!x && !y && !drag.moved)) return;
    drag.moved = true;
    const { origin, view } = drag;
    move(origin, origin.x + x / view.scale, origin.y + y / view.scale, 8 / view.scale);
  }
  const widget = <box orientation={Gtk.Orientation.VERTICAL} spacing={8} class="arrangement-panel">
    <Gtk.DrawingArea class="arrangement-map" contentHeight={226} hexpand focusable
      $={(self: Gtk.DrawingArea) => { canvas = self; self.set_draw_func(draw); }}>
      <Gtk.GestureDrag button={Gdk.BUTTON_PRIMARY} onDragBegin={startDrag} onDragUpdate={updateDrag}
        onDragEnd={(gesture, x, y) => { updateDrag(gesture, x, y); drag = null; canvas.queue_draw(); }}
        onCancel={() => { drag = null; canvas.queue_draw(); }} />
    </Gtk.DrawingArea>
    <label xalign={0} wrap class="menu-row-detail" label={createComputed(() => {
      const tile = active();
      if (!tile || current().length < 2) return "Connect at least two extended displays to rearrange them.";
      return `${tile.name} · ${tile.width} × ${tile.height} logical px · Position ${tile.x}, ${tile.y}`;
    })} />
    <label xalign={0} wrap class="menu-error" label={problem} visible={problem(message => !!message)} />
    <box spacing={8} halign={Gtk.Align.END}>
      <button label="Discard" sensitive={createComputed(() => changed() && !busy())} onClicked={reset} />
      <button label="Apply layout" class="suggested-action" sensitive={ready} onClicked={submit} />
    </box>
  </box> as Gtk.Box;
  createEffect(() => { tiles(); active(); canvas.queue_draw(); });
  return { widget, key, reset, focus: () => canvas.grab_focus() };
}
