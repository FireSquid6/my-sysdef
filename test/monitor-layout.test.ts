import { expect, test } from "bun:test";
import { layoutError, monitorTiles, snapTile, validPositions } from "../scripts/monitor-layout";

const left = { name: "DP-1", x: -800, y: 0, width: 800, height: 600 };
const right = { name: "HDMI-A-1", x: 0, y: 50, width: 1000, height: 750 };

test("previews logical extents, including fractional scale and rotation, but excludes mirrors", () => {
  const rotated = { ...right, width: 1920, height: 1080, scale: 1.5, transform: 1 };
  expect(monitorTiles([{ ...left, scale: 1 }, rotated, { ...rotated, name: "DP-3", mirrorOf: left.name }]))
    .toEqual([left, { ...right, width: 720, height: 1280 }]);
});

test("snaps nearby edges and rejects overlap, gaps, corner-only contact, and stale output sets", () => {
  const tiles = [left, right];
  expect(snapTile({ ...left, x: -794 }, tiles, 10).x).toBe(-800);
  expect(layoutError(tiles, tiles)).toBe("");
  expect(layoutError(tiles, [{ ...left, x: -799 }, right])).toMatch(/overlap/i);
  expect(layoutError(tiles, [{ ...left, x: -801 }, right])).toMatch(/join/i);
  expect(layoutError(tiles, [{ ...left, y: -550 }, right])).toMatch(/join/i);
  expect(layoutError(tiles, [left])).toMatch(/changed/i);
  expect(validPositions([{ ...left, x: 0.25 }])).toBe(false);
  expect(validPositions([{ ...left, name: "--off" }, { ...right, x: null }])).toBe(false);
});
