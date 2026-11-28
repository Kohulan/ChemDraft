import type { ShortcutPlatform, ShortcutRegistry } from "@chemdraft/shortcut-engine";
import { ZOOM_MENU_COMMAND_IDS } from "./documentZoom";
import { detectDesktopShortcutPlatform, isTextFieldKey } from "./keyboardShortcuts";
import { aboutCommand } from "./about/aboutCommand";
import { SHOW_TOUR_COMMAND } from "./tour/tourCommands";

/** Native app menu routes, mirrored from lib.rs MENU_COMMAND_IDS by a parity test.
 * Close Window is absent: its native action closes the palette, not the document tab. */
export const NATIVE_MENU_COMMAND_IDS: ReadonlySet<string> = new Set([
  "table.insertDialog",
  "template.insertDialog",
  "edit.undo",
  "edit.redo",
  "edit.selectAll",
  "clipboard.copyAs.smiles",
  "clipboard.copyAs.inchi",
  "clipboard.copyAs.inchiKey",
  "clipboard.copyAs.cdxml",
  "clipboard.copyAs.mol",
  "clipboard.copyAs.molV2000",
  "clipboard.copyAs.svg",
  "clipboard.copyAs.png",
  "document.new",
  "document.open",
  "document.save",
  "document.saveAs",
  "export.open",
  "page.setSize.letter",
  "page.setSize.legal",
  "page.setSize.a4",
  "page.setSize.a3",
  "page.setSize.a2",
  "page.setSize.a1",
  "page.setSize.a0",
  "page.setSize.a5",
  "page.setSizeCustom",
  "page.setOrientation.portrait",
  "page.setOrientation.landscape",
  "view.zoomIn",
  "view.zoomOut",
  "view.zoomPercent.100",
  "view.toggleRulers",
  "view.toggleCrosshairs",
  "view.customizeToolbars",
  "view.customizeMainToolbar",
  "layout.group",
  "layout.ungroup",
  "view.toggle3dDebugger",
  "view.togglePreferences",
  "structure.cleanup2d",
  "text.convertToAtomLabel",
  "analyze.molecularProperties",
  "chemistry.validateSelection",
  "structure.openInteractive3d",
  "plugins.manage",
  "plugins.vibeCodeStarter",
  aboutCommand.id,
  SHOW_TOUR_COMMAND,
  "help.reportBug",
]);

/**
 * Menu commands a palette forwards itself on macOS instead of leaving the key to AppKit. AppKit's
 * key equivalent matches only the menu's own chord (Cmd+=), not the other chords the registry
 * binds to these commands: Cmd+Shift+= (how "Cmd+plus" is usually typed) and the classic
 * Shift+Cmd+> / Shift+Cmd+<. Forwarding calls preventDefault, which keeps AppKit's menu out, so
 * each press still zooms exactly once.
 */
const PALETTE_FORWARDED_MENU_COMMAND_IDS: ReadonlySet<string> = new Set(ZOOM_MENU_COMMAND_IDS);

/** Whether a palette leaves a resolved app chord to the native menu's key equivalent. */
export function paletteLeavesChordToNativeMenu(commandId: string, platform: ShortcutPlatform): boolean {
  return platform === "macos" && NATIVE_MENU_COMMAND_IDS.has(commandId) && !PALETTE_FORWARDED_MENU_COMMAND_IDS.has(commandId);
}

/** Resolve app actions through the palette's actual bindings, bypassing only the registry's
 * text-target filter. Editing, clipboard and drawing commands never use this route. A key that
 * belongs to a focused text control (`isTextFieldKey`, asked of `target`: the palette's own key
 * target, which is the leased control while focus is still being acquired) is never an app action
 * here, so the palette neither cancels it, commits a draft for it, nor forwards it. */
export function paletteMenuShortcut(
  event: KeyboardEvent,
  registry: ShortcutRegistry,
  target: EventTarget | null = event.target,
  platform: ShortcutPlatform = detectDesktopShortcutPlatform()
): string | undefined {
  if (event.defaultPrevented || event.isComposing || !(event.ctrlKey || event.metaKey || event.altKey)) return;
  if (isTextFieldKey({ key: event.key, altKey: event.altKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey, target }, platform)) return;
  const command = registry.resolve({
    key: event.key, ctrlKey: event.ctrlKey, metaKey: event.metaKey,
    altKey: event.altKey, shiftKey: event.shiftKey, repeat: event.repeat
  });
  return command && /^(document|export|view|app)\./.test(command) ? command : undefined;
}
