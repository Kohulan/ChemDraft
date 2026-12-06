import type { ShortcutPlatform } from "@chemdraft/shortcut-engine";

/**
 * One placement rule for every palette popover (toolbar flyouts, color pickers, the E/Z menu) and
 * the palette tooltip: the final, content-fit window must lie completely inside the work area of
 * the monitor its anchor is on (taskbar, menu bar and Dock excluded).
 *
 * Everything here is in ChemDraft's global logical space, the one `window_logical_position`,
 * `monitor_logical_bounds_at` and `set_current_window_global_position` use: on each monitor its
 * physical pixels divided by that monitor's own scale. Anchors arrive in that space already (the
 * opener adds its CSS offsets times `cssToNativeLogicalFactor`), and the work area comes from the
 * destination monitor (`monitorPlacementAreaAt`). Only the window's own extent has to be converted
 * here, from its CSS measurement (`popoverLogicalSize`).
 */

export interface PlacementBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface PlacementSize {
  width: number;
  height: number;
}

/** Where a popover goes. `x`/`y` is its preferred top-left (under, or beside, its anchor). */
export interface PopoverPlacementAnchor {
  x: number;
  y: number;
  /** Where the popover's RIGHT edge goes when it flips to the other side of its anchor. Only a
   *  side-opening popover has one; one that opens below shifts left instead. */
  flipX?: number;
  /** Where the popover's BOTTOM edge goes when it flips above its anchor. */
  flipY?: number;
}

/** How one axis was resolved, for diagnostics and tests. */
export type AxisPlacement = "preferred" | "flipped" | "clamped" | "pinned";

export interface PopoverPlacement {
  x: number;
  y: number;
  horizontal: AxisPlacement;
  vertical: AxisPlacement;
}

const finitePositive = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value) && value > 0;

/** Convert a page measurement to whole device pixels that cover it. */
export function contentPhysicalSize(size: PlacementSize, pixelRatio: number): PlacementSize {
  const ratio = finitePositive(pixelRatio) ? pixelRatio : 1;
  const coveringExtent = (length: number) => Math.max(length > 0 ? 1 : 0, Math.ceil(length * ratio));
  return { width: coveringExtent(size.width), height: coveringExtent(size.height) };
}

/**
 * The extent, in global logical units of the destination monitor, of a popover window sized to a
 * CSS measurement the way the popover sizes itself. Windows fits the window in device pixels with
 * the page's own CSS-to-device ratio (`contentPhysicalSize`; Text size above 100% makes that ratio
 * larger than the monitor scale), and the window then spans those pixels divided by the scale of
 * the monitor it is on. macOS and Linux size in logical units, whole CSS pixels.
 */
export function popoverLogicalSize(
  cssSize: PlacementSize,
  { platform, pageRatio, monitorScale }: { platform: ShortcutPlatform; pageRatio: number; monitorScale?: number }
): PlacementSize {
  if (platform === "windows") {
    const physical = contentPhysicalSize(cssSize, pageRatio);
    // Without the monitor's scale (an older native side), assume no Text scaling.
    const scale = finitePositive(monitorScale) ? monitorScale : finitePositive(pageRatio) ? pageRatio : 1;
    return { width: physical.width / scale, height: physical.height / scale };
  }
  return { width: Math.ceil(cssSize.width), height: Math.ceil(cssSize.height) };
}

/**
 * One axis: keep the preferred start when the whole extent fits; past the far edge, flip to the
 * other side of the anchor when that fits; otherwise clamp into the area. An extent at least as
 * large as the area is pinned to its start edge (the content keeps its own scrolling), never
 * shrunk. `margin` is a gap kept from both edges while it fits.
 */
function placeAxis(
  preferred: number, extent: number, flipEnd: number | undefined, start: number, end: number, margin: number
): { at: number; placement: AxisPlacement } {
  const room = end - start;
  if (extent >= room) return { at: start, placement: "pinned" };
  const gap = Math.max(0, Math.min(margin, (room - extent) / 2));
  const min = start + gap;
  const max = end - gap - extent;
  if (preferred >= min && preferred <= max) return { at: preferred, placement: "preferred" };
  if (preferred > max && flipEnd !== undefined && Number.isFinite(flipEnd)) {
    const flipped = flipEnd - extent;
    if (flipped >= min && flipped <= max) return { at: flipped, placement: "flipped" };
  }
  return { at: Math.min(Math.max(preferred, min), max), placement: "clamped" };
}

/**
 * Place a window of `size` (global logical) for `anchor` fully inside `workArea`. With no work
 * area (the anchor is on no known monitor), the preferred position stands: a popover at its
 * anchor beats one on the wrong screen.
 */
export function placePopoverInWorkArea(input: {
  anchor: PopoverPlacementAnchor;
  size: PlacementSize;
  workArea?: PlacementBounds;
  margin?: number;
}): PopoverPlacement {
  const { anchor, size, workArea, margin = 0 } = input;
  if (!workArea) return { x: anchor.x, y: anchor.y, horizontal: "preferred", vertical: "preferred" };
  const horizontal = placeAxis(anchor.x, size.width, anchor.flipX, workArea.left, workArea.right, margin);
  const vertical = placeAxis(anchor.y, size.height, anchor.flipY, workArea.top, workArea.bottom, margin);
  return { x: horizontal.at, y: vertical.at, horizontal: horizontal.placement, vertical: vertical.placement };
}

/** The point to find the anchor's monitor by: inside the anchor itself when its far edge is known
 *  (the preferred top-left may sit just past a monitor edge when the anchor is at that edge). */
export function popoverAnchorProbe(anchor: PopoverPlacementAnchor): { x: number; y: number } {
  const finite = (value: number | undefined): value is number => value !== undefined && Number.isFinite(value);
  return {
    x: finite(anchor.flipX) ? (anchor.x + anchor.flipX) / 2 : anchor.x,
    y: finite(anchor.flipY) ? (anchor.y + anchor.flipY) / 2 : anchor.y
  };
}

/**
 * Where the popover window goes, from its CSS measurement, the page ratio that measurement was
 * taken at, the platform, and the anchor monitor's work area and scale. Every popover path (the
 * reveal and the refit after a scale or page-ratio change) calls this one function.
 */
export function placePopoverWindow(input: {
  anchor: PopoverPlacementAnchor;
  cssSize: PlacementSize;
  platform: ShortcutPlatform;
  pageRatio: number;
  area?: { workArea: PlacementBounds; scale?: number };
}): PopoverPlacement {
  const { anchor, cssSize, platform, pageRatio, area } = input;
  const size = popoverLogicalSize(cssSize, { platform, pageRatio, monitorScale: area?.scale });
  return placePopoverInWorkArea({ anchor, size, workArea: area?.workArea });
}
