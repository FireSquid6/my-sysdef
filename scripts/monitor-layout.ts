export type Position = { name: string; x: number; y: number };
export type Display = Position & {
  width: number; height: number; scale: number; transform?: number; mirrorOf?: string;
};
export type Tile = Position & { width: number; height: number };

export function monitorTiles(displays: Display[]): Tile[] {
  const extended = displays.filter(display => !display.mirrorOf || display.mirrorOf === "none");
  return extended.map(display => {
    const rotated = (display.transform ?? 0) % 2 !== 0;
    return {
      name: display.name, x: display.x, y: display.y,
      width: Math.round((rotated ? display.height : display.width) / display.scale),
      height: Math.round((rotated ? display.width : display.height) / display.scale),
    };
  });
}

const overlap = (start: number, end: number, otherStart: number, otherEnd: number) =>
  Math.min(end, otherEnd) > Math.max(start, otherStart);

export function layoutError(current: Tile[], positions: Position[]): string {
  const byName = new Map(positions.map(position => [position.name, position]));
  if (byName.size !== positions.length || byName.size !== current.length ||
      current.some(tile => !byName.has(tile.name))) {
    return "Connected displays changed. Reopen Arrangement and try again.";
  }
  const placed = current.map(tile => ({ ...tile, ...byName.get(tile.name)! }));
  const connected = new Set(placed.slice(0, 1));
  for (const tile of connected) {
    for (const other of placed) {
      if (tile === other) continue;
      const right = tile.x + tile.width, bottom = tile.y + tile.height;
      const otherRight = other.x + other.width, otherBottom = other.y + other.height;
      const sharedX = overlap(tile.x, right, other.x, otherRight);
      const sharedY = overlap(tile.y, bottom, other.y, otherBottom);
      if (sharedX && sharedY) return "Displays cannot overlap.";
      if (sharedX && (bottom === other.y || otherBottom === tile.y) ||
          sharedY && (right === other.x || otherRight === tile.x)) connected.add(other);
    }
  }
  if (connected.size !== placed.length) return "Join the displays along their edges so the pointer can cross.";
  return "";
}

export function snapTile(tile: Tile, others: Tile[], distance: number): Tile {
  const nearest = (origin: number, targets: number[]) => {
    let best = origin;
    let gap = distance;
    for (const target of targets) {
      const difference = Math.abs(target - origin);
      if (difference > gap) continue;
      gap = difference;
      best = target;
    }
    return best;
  };
  const xTargets: number[] = [], yTargets: number[] = [];
  for (const other of others) {
    if (other.name === tile.name) continue;
    if (overlap(tile.y - distance, tile.y + tile.height + distance, other.y, other.y + other.height)) {
      const right = other.x + other.width;
      xTargets.push(other.x, right, other.x - tile.width, right - tile.width);
    }
    if (overlap(tile.x - distance, tile.x + tile.width + distance, other.x, other.x + other.width)) {
      const bottom = other.y + other.height;
      yTargets.push(other.y, bottom, other.y - tile.height, bottom - tile.height);
    }
  }
  return { ...tile, x: nearest(tile.x, xTargets), y: nearest(tile.y, yTargets) };
}

export function validPositions(value: unknown): value is Position[] {
  return Array.isArray(value) && value.every(position => position && typeof position.name === "string" &&
    /^[a-zA-Z0-9_.:-]+$/.test(position.name) && [position.x, position.y].every(coord =>
      Number.isSafeInteger(coord) && Math.abs(coord) <= 100_000));
}

export function samePositions(left: Position[], right: Position[]): boolean {
  return left.length === right.length && left.every(tile => right.some(other =>
    tile.name === other.name && tile.x === other.x && tile.y === other.y));
}
