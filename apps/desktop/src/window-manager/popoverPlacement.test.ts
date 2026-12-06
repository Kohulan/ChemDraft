import { describe, expect, it } from "vitest";
import type { ShortcutPlatform } from "@chemdraft/shortcut-engine";
import {
  contentPhysicalSize, placePopoverInWorkArea, placePopoverWindow, popoverAnchorProbe, popoverLogicalSize,
  type PlacementBounds, type PopoverPlacementAnchor
} from "./popoverPlacement";

// The Windows hands-on machine: display 200% (DPI 192), work area 2880x1210 physical, which is
// 1440x605 in the global logical space (each monitor divided by its own scale).
const SCALE = 2;
const WORK_AREA: PlacementBounds = { left: 0, top: 0, right: 1440, bottom: 605 };
const PHYSICAL_WORK_AREA = { width: 2880, height: 1210 };

type CssRect = { left: number; top: number; right: number; bottom: number };

/** Open a popover of `cssSize` under the CSS rectangle `anchor` of a window whose inner origin is
 *  the work area's top-left, as the openers do: native origin plus CSS offsets times the factor. */
function openUnder(anchor: CssRect, cssSize: { width: number; height: number }, pageRatio: number, {
  platform = "windows", scale = SCALE, workArea = WORK_AREA, origin
}: { platform?: ShortcutPlatform; scale?: number; workArea?: PlacementBounds; origin?: { x: number; y: number } } = {}) {
  origin ??= { x: workArea.left, y: workArea.top };
  const factor = platform === "windows" ? pageRatio / scale : 1;
  const placementAnchor: PopoverPlacementAnchor = {
    x: origin.x + anchor.left * factor, y: origin.y + (anchor.bottom + 4) * factor, flipY: origin.y + (anchor.top - 4) * factor
  };
  const placed = placePopoverWindow({ anchor: placementAnchor, cssSize, platform, pageRatio, area: { workArea, scale } });
  const physical = platform === "windows" ? contentPhysicalSize(cssSize, pageRatio)
    : { width: Math.ceil(cssSize.width) * scale, height: Math.ceil(cssSize.height) * scale };
  // What the page reports in CSS px from the work area's top, as the hands-on measured it.
  const css = (logicalY: number) => (logicalY - workArea.top) / factor;
  const before = { top: css(placementAnchor.y), bottom: css(placementAnchor.y) + cssSize.height };
  const after = { top: css(placed.y), bottom: css(placed.y) + cssSize.height };
  // Native placement rounds the global logical point to physical pixels with the monitor's scale.
  const frame = {
    left: Math.round(placed.x * scale), top: Math.round(placed.y * scale),
    right: Math.round(placed.x * scale) + physical.width, bottom: Math.round(placed.y * scale) + physical.height
  };
  return { placed, before, after, frame };
}

function expectInsideWorkArea(frame: { left: number; top: number; right: number; bottom: number },
  workArea = WORK_AREA, scale = SCALE) {
  expect(frame.left).toBeGreaterThanOrEqual(Math.round(workArea.left * scale));
  expect(frame.top).toBeGreaterThanOrEqual(Math.round(workArea.top * scale));
  expect(frame.right).toBeLessThanOrEqual(Math.round(workArea.right * scale));
  expect(frame.bottom).toBeLessThanOrEqual(Math.round(workArea.bottom * scale));
}

describe("placePopoverInWorkArea", () => {
  const size = { width: 200, height: 300 };

  it("keeps the preferred place under the anchor when it fits", () => {
    expect(placePopoverInWorkArea({ anchor: { x: 100, y: 100, flipY: 70 }, size, workArea: WORK_AREA }))
      .toEqual({ x: 100, y: 100, horizontal: "preferred", vertical: "preferred" });
  });

  it("flips above the anchor when the bottom overflows and it fits above", () => {
    expect(placePopoverInWorkArea({ anchor: { x: 100, y: 400, flipY: 370 }, size, workArea: WORK_AREA }))
      .toEqual({ x: 100, y: 70, horizontal: "preferred", vertical: "flipped" });
  });

  it("clamps into the work area when there is no room above either", () => {
    expect(placePopoverInWorkArea({ anchor: { x: 100, y: 400, flipY: 250 }, size, workArea: WORK_AREA }))
      .toEqual({ x: 100, y: 305, horizontal: "preferred", vertical: "clamped" });
    // An anchor without a flip edge clamps too.
    expect(placePopoverInWorkArea({ anchor: { x: 100, y: 400 }, size, workArea: WORK_AREA }).y).toBe(305);
  });

  it("shifts left when the right edge overflows, and flips a side-opening popover", () => {
    expect(placePopoverInWorkArea({ anchor: { x: 1400, y: 100 }, size, workArea: WORK_AREA }))
      .toEqual({ x: 1240, y: 100, horizontal: "clamped", vertical: "preferred" });
    expect(placePopoverInWorkArea({ anchor: { x: 1400, y: 100, flipX: 1300 }, size, workArea: WORK_AREA }))
      .toMatchObject({ x: 1100, horizontal: "flipped" });
    // A side flip that does not fit either is clamped.
    expect(placePopoverInWorkArea({ anchor: { x: 1400, y: 100, flipX: 150 }, size, workArea: WORK_AREA }))
      .toMatchObject({ x: 1240, horizontal: "clamped" });
    // A preferred start past the LEFT edge is clamped right, never flipped.
    expect(placePopoverInWorkArea({ anchor: { x: -30, y: 100, flipX: 900 }, size, workArea: WORK_AREA }))
      .toMatchObject({ x: 0, horizontal: "clamped" });
  });

  it("pins a popover larger than the work area to its top-left edge without shrinking it", () => {
    const placed = placePopoverInWorkArea({ anchor: { x: 300, y: 400, flipY: 380 }, size: { width: 1600, height: 700 }, workArea: WORK_AREA });
    expect(placed).toEqual({ x: 0, y: 0, horizontal: "pinned", vertical: "pinned" });
    // Exactly the work area's size fits only at its edge.
    expect(placePopoverInWorkArea({ anchor: { x: 30, y: 30 }, size: { width: 1440, height: 605 }, workArea: WORK_AREA }))
      .toMatchObject({ x: 0, y: 0 });
  });

  it("keeps a margin while it fits and gives it up before overflowing", () => {
    expect(placePopoverInWorkArea({ anchor: { x: 1400, y: 590 }, size, workArea: WORK_AREA, margin: 4 }))
      .toMatchObject({ x: 1236, y: 301 });
    expect(placePopoverInWorkArea({ anchor: { x: 1400, y: 590 }, size: { width: 1438, height: 603 }, workArea: WORK_AREA, margin: 4 }))
      .toMatchObject({ x: 1, y: 1 });
  });

  it("places at the anchor when its monitor is unknown", () => {
    expect(placePopoverInWorkArea({ anchor: { x: 5000, y: 5000, flipY: 4000 }, size }))
      .toEqual({ x: 5000, y: 5000, horizontal: "preferred", vertical: "preferred" });
  });

  it("uses a negative-origin second monitor's own work area", () => {
    // A 100% monitor LEFT of the 200% primary (logical -1920..0) with a 40 px taskbar.
    const left = { left: -1920, top: 0, right: 0, bottom: 1040 };
    // A picker opened near its right edge stays on it instead of running onto the primary.
    expect(placePopoverInWorkArea({ anchor: { x: -100, y: 900, flipY: 870 }, size: { width: 310, height: 186 }, workArea: left }))
      .toEqual({ x: -310, y: 684, horizontal: "clamped", vertical: "flipped" });
    // A monitor ABOVE the primary (negative y).
    const above = { left: 0, top: -1080, right: 1920, bottom: -40 };
    expect(placePopoverInWorkArea({ anchor: { x: 10, y: -100, flipY: -130 }, size: { width: 310, height: 186 }, workArea: above }))
      .toMatchObject({ y: -316, vertical: "flipped" });
  });
});

describe("popoverLogicalSize", () => {
  it.each([
    [2, { width: 196, height: 229 }, { width: 196, height: 229 }],
    [2.5, { width: 196, height: 229 }, { width: 245, height: 286.5 }],
    [3, { width: 196, height: 229 }, { width: 294, height: 343.5 }]
  ])("spans the Windows device pixels over the monitor scale at page ratio %s", (pageRatio, css, logical) => {
    expect(popoverLogicalSize(css, { platform: "windows", pageRatio, monitorScale: 2 })).toEqual(logical);
  });

  it("sizes macOS and Linux windows in whole CSS pixels, whatever the scale", () => {
    for (const platform of ["macos", "linux"] as const) {
      expect(popoverLogicalSize({ width: 310.2, height: 185.5 }, { platform, pageRatio: 2, monitorScale: 2 }))
        .toEqual({ width: 311, height: 186 });
    }
  });

  it("assumes no Text scaling on Windows when the monitor scale is unknown", () => {
    expect(popoverLogicalSize({ width: 100, height: 52 }, { platform: "windows", pageRatio: 1.25 }))
      .toEqual({ width: 100, height: 52 });
  });
});

describe("popoverAnchorProbe", () => {
  it("finds the monitor inside the anchor, not at the popover's preferred corner", () => {
    expect(popoverAnchorProbe({ x: 10, y: 1084, flipY: 1050 })).toEqual({ x: 10, y: 1067 });
    expect(popoverAnchorProbe({ x: 120, y: 20, flipX: 80 })).toEqual({ x: 100, y: 20 });
    expect(popoverAnchorProbe({ x: 10, y: 20 })).toEqual({ x: 10, y: 20 });
  });
});

// The four cases the Windows hands-on reported at display 200%, 2880x1210 physical work area.
describe("Windows display 200% hands-on cases", () => {
  const EZ = { width: 196, height: 229 };
  const PICKER = { width: 310, height: 186 };

  it("E/Z at Text 125: flips above the badge instead of running off-screen", () => {
    // Work area 484 CSS tall. Before: 362-591 CSS, all three choices off-screen.
    const { before, after, frame, placed } = openUnder({ left: 600, top: 351, right: 614, bottom: 358 }, EZ, 2.5);
    expect(before).toEqual({ top: 362, bottom: 591 });
    expect(placed.vertical).toBe("flipped");
    expect(after.top).toBeCloseTo(117.8, 5);
    expect(after.bottom).toBeCloseTo(346.8, 5);
    expectInsideWorkArea(frame);
  });

  it("E/Z at Text 150: no room above either, so it is clamped fully inside", () => {
    // Work area 403.3 CSS tall. Before: 240-469 CSS, two choices under the taskbar.
    const { before, after, frame, placed } = openUnder({ left: 600, top: 229, right: 614, bottom: 236 }, EZ, 3);
    expect(before).toEqual({ top: 240, bottom: 469 });
    expect(placed.vertical).toBe("clamped");
    expect(after.top).toBeCloseTo(PHYSICAL_WORK_AREA.height / 3 - 229, 5);
    expect(after.bottom).toBeCloseTo(PHYSICAL_WORK_AREA.height / 3, 5);
    expect(frame.bottom).toBe(PHYSICAL_WORK_AREA.height);
    expectInsideWorkArea(frame);
  });

  it("Art color picker at Text 125: flips above its button instead of running 101 CSS px below", () => {
    const { before, after, frame, placed } = openUnder({ left: 40, top: 371, right: 68, bottom: 395 }, PICKER, 2.5);
    expect(before).toEqual({ top: 399, bottom: 585 });
    expect(before.bottom - PHYSICAL_WORK_AREA.height / 2.5).toBe(101);
    expect(placed.vertical).toBe("flipped");
    expect(after).toEqual({ top: 181, bottom: 367 });
    expectInsideWorkArea(frame);
  });

  it("Art color picker at Text 150: flips above its button instead of 8 px under the taskbar", () => {
    const buttonBottom = PHYSICAL_WORK_AREA.height / 3 + 8 - 186 - 4;
    const { before, after, frame, placed } = openUnder({ left: 40, top: buttonBottom - 28, right: 68, bottom: buttonBottom }, PICKER, 3);
    expect(before.bottom - PHYSICAL_WORK_AREA.height / 3).toBeCloseTo(8, 5);
    expect(placed.vertical).toBe("flipped");
    expect(after.bottom).toBeCloseTo(buttonBottom - 28 - 4, 5);
    expectInsideWorkArea(frame);
  });

  it.each([2, 2.5, 3])("keeps E/Z and the picker fully inside at page ratio %s from anywhere on screen", pageRatio => {
    const cssHeight = PHYSICAL_WORK_AREA.height / pageRatio;
    const cssWidth = PHYSICAL_WORK_AREA.width / pageRatio;
    for (const size of [EZ, PICKER]) {
      for (let top = 0; top < cssHeight - 10; top += 17) {
        for (const left of [0, cssWidth / 2, cssWidth - 20]) {
          const { frame } = openUnder({ left, top, right: left + 14, bottom: top + 7 }, size, pageRatio);
          expectInsideWorkArea(frame);
        }
      }
    }
  });

  it("is the same rule on macOS, whose work area excludes the menu bar and Dock", () => {
    // A 1512x982 point Retina display with a 33 pt menu bar and a 70 pt Dock.
    const workArea = { left: 0, top: 33, right: 1512, bottom: 912 };
    const { placed, frame } = openUnder({ left: 1450, top: 820, right: 1478, bottom: 848 }, PICKER, 2,
      { platform: "macos", workArea, origin: { x: 0, y: 0 } });
    expect(placed).toMatchObject({ x: 1512 - 310, horizontal: "clamped", y: 820 - 4 - 186, vertical: "flipped" });
    expectInsideWorkArea(frame, workArea);
  });
});
