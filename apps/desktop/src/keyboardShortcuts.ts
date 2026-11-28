import {
  createShortcutRegistry,
  detectShortcutPlatform,
  parseShortcutDisplay,
  shortcutsFromCommands,
  type CommandShortcut,
  type KeyboardEventLike,
  type ShortcutOverrides,
  type ShortcutPlatform,
  type ShortcutRegistry
} from "@chemdraft/shortcut-engine";
import {
  copyAsActions,
  editActions,
  pageOrientationActions,
  pageSizeActions,
  selectionNudgeActions,
  textToolbarActions,
  toolbarCustomizationActions,
  viewActions,
  type CommandSpec
} from "./commands";
import { applyKeybindingSchemeToCommands } from "./keybindingScheme";
import { ZOOM_MENU_COMMAND_IDS } from "./documentZoom";
import { isEditableTarget } from "./editableTarget";
export { isBrowserReloadChord } from "./browserReloadGuard";

/** Document coordinates use CSS-pixel units, with positive y pointing down the page. */
export function arrowNudgeOffset(key: string, shift = false): { x: number; y: number } | undefined {
  const step = shift ? 10 : 1;
  switch (key) {
    case "ArrowLeft": return { x: -step, y: 0 };
    case "ArrowRight": return { x: step, y: 0 };
    case "ArrowUp": return { x: 0, y: -step };
    case "ArrowDown": return { x: 0, y: step };
    default: return undefined;
  }
}

export function arrowNudgeContinuesBurst(lastPress: number | undefined, now: number): boolean {
  return lastPress !== undefined && now >= lastPress && now - lastPress < 1000;
}

/** Controls keep their own arrow navigation, including toolbar flyout buttons. */
export function isArrowNudgeEditorTarget(target: EventTarget | null): boolean {
  return isEditableTarget(target) || (target instanceof Element && !!target.closest("input, textarea, select, button"));
}

/**
 * Chords bound in addition to a command's own `shortcut`; an entry without a `platform` applies on
 * every platform. Windows and Linux redo with Ctrl+Y as well as Ctrl+Shift+Z — and the native
 * Edit ▸ Redo item there is a predefined muda item that works by SENDING Ctrl+Y to the focused
 * window, so without this binding the menu item it labels "Ctrl+Y" silently does nothing.
 *
 * Zoom In/Out are Cmd/Ctrl+= and Cmd/Ctrl+- (the View menu's keys); the classic Magnify/Reduce
 * chords the set used before 1.2.3 stay bound beside them so those keys keep working.
 */
const PLATFORM_ALTERNATE_SHORTCUTS: readonly CommandShortcut[] = [
  { commandId: "edit.redo", keys: ["Ctrl", "Y"], platform: "windows" },
  { commandId: "edit.redo", keys: ["Ctrl", "Y"], platform: "linux" },
  { commandId: "view.zoomIn", keys: ["Shift", "Cmd", ">"] },
  { commandId: "view.zoomOut", keys: ["Shift", "Cmd", "<"] }
];

export interface DesktopShortcutRegistryOptions {
  platform?: ShortcutPlatform;
  includeDisabled?: boolean;
  overrides?: ShortcutOverrides;
}

/**
 * Windows and Linux keep a document window open after closing its final drawing, replacing that
 * drawing through the ordinary close-tab path (a dirty one asks "Save changes?" first). macOS leaves
 * its final Cmd+W to the native Close Window action instead. Linux has no Ctrl+W menu accelerator
 * (the webview owns the shortcut), so leaving the command disabled there made Ctrl+W on the only
 * drawing do nothing. Keep the platform explicit so tests can cover every policy from one host.
 */
export function enableLastDocumentCloseAction(
  commands: readonly CommandSpec[],
  platform: ShortcutPlatform = detectDesktopShortcutPlatform()
): CommandSpec[] {
  if (platform === "macos") return [...commands];
  return commands.map((command) => command.id === "document.closeTab"
    ? { ...command, enabled: true, disabledReason: undefined }
    : command);
}

/**
 * The commands the document window binds keys for. One function so the app and its tests build the
 * same list: the tests used to check `allShellCommands`, which the app never fed to its registry, so
 * a command missing here (Copy As) passed every test and only worked on macOS — where WebKit hands an
 * unclaimed key to the native menu's accelerator. WebView2 never does, so on Windows a chord this
 * list misses is dead. The hover hotkeys (element and nickname keys) are deliberately absent: they
 * belong to the hovered-target path, not to global bindings.
 */
export function createMainWindowShortcutCommands(
  state: {
    quickActions: readonly CommandSpec[];
    layerActions: readonly CommandSpec[];
    toolCommandSpecs: readonly CommandSpec[];
  },
  overrides?: ShortcutOverrides,
  platform?: ShortcutPlatform
): CommandSpec[] {
  return applyKeybindingSchemeToCommands([
    ...state.quickActions,
    ...state.layerActions,
    ...copyAsActions,
    ...editActions,
    ...selectionNudgeActions,
    ...state.toolCommandSpecs,
    ...viewActions,
    ...pageSizeActions,
    ...pageOrientationActions,
    ...textToolbarActions,
    ...toolbarCustomizationActions
  ].filter(command => !isHoverOnlyShortcutCommand(command.id)), overrides, platform);
}

export function createDesktopShortcutRegistry(
  commands: readonly CommandSpec[],
  platformOrOptions: ShortcutPlatform | DesktopShortcutRegistryOptions = detectDesktopShortcutPlatform()
): ShortcutRegistry {
  const options = typeof platformOrOptions === "string"
    ? { platform: platformOrOptions }
    : platformOrOptions;
  const platform = options.platform ?? detectDesktopShortcutPlatform();
  const shortcutCommands = options.includeDisabled
    ? commands.map((command) => ({ ...command, enabled: true }))
    : commands;

  const commandShortcuts = shortcutsFromCommands(shortcutCommands).filter(shortcut => !isHoverOnlyShortcutCommand(shortcut.commandId));
  for (const shortcut of [...commandShortcuts]) {
    const extras = options.overrides?.commands?.[shortcut.commandId]?.slice(1) ?? [];
    commandShortcuts.push(...extras.map(key => ({ commandId: shortcut.commandId, keys: parseShortcutDisplay(key) })));
  }
  const boundCommandIds = new Set(commandShortcuts.map((shortcut) => shortcut.commandId));
  // An alternate follows its command: a disabled or absent command gets no extra chord either.
  const alternates = PLATFORM_ALTERNATE_SHORTCUTS.filter(shortcut => boundCommandIds.has(shortcut.commandId) &&
    !Object.hasOwn(options.overrides?.commands ?? {}, shortcut.commandId));

  return createShortcutRegistry([...commandShortcuts, ...alternates], {
    platform
  });
}

const ZOOM_CHORD_COMMAND_IDS: ReadonlySet<string> = new Set(ZOOM_MENU_COMMAND_IDS);

/** Keys that move the caret or edit text in a field, whatever modifiers are held. */
const TEXT_EDITING_KEYS: ReadonlySet<string> = new Set([
  "arrowleft", "arrowright", "arrowup", "arrowdown", "home", "end", "pageup", "pagedown", "backspace", "delete"
]);

/**
 * Whether a key, pressed in a text field, would type or edit text there: a key without Cmd or Ctrl
 * (bare, Shift, or Alt/Option with it); Ctrl+Alt off macOS, which is AltGr and types characters on
 * many layouts; and the caret and deletion keys (arrows, Home/End, Page Up/Down, Backspace, Delete)
 * with any modifiers. Pure: it looks at the key and modifiers only. `isTextFieldKey` adds the
 * focused-field test; the native menu asks this alone to decide which zoom keys may become menu
 * accelerators (`nativeMenuShortcutOverrides`).
 */
export function keyTypesOrEditsText(
  event: Pick<KeyboardEventLike, "key" | "altKey" | "ctrlKey" | "metaKey">,
  platform: ShortcutPlatform = detectDesktopShortcutPlatform()
): boolean {
  if (TEXT_EDITING_KEYS.has(event.key.toLowerCase())) return true;
  if (!event.ctrlKey && !event.metaKey) return true;
  return platform !== "macos" && !!event.ctrlKey && !!event.altKey && !event.metaKey;
}

/**
 * THE text-ownership test: whether a key event belongs to a focused text control (a text or number
 * input, a textarea, a text box or label editor, contenteditable) because it would type or edit text
 * there (`keyTypesOrEditsText`). Such a key is the field's: the document window and the palettes
 * never cancel it, commit a draft for it, forward it or run a command from it, whatever command the
 * user gave it. Every path that resolves app or zoom keys while a field may have focus asks this
 * first (`isZoomChordInTextField`, `paletteMenuShortcut`).
 */
export function isTextFieldKey(
  event: Pick<KeyboardEventLike, "key" | "altKey" | "ctrlKey" | "metaKey" | "target">,
  platform: ShortcutPlatform = detectDesktopShortcutPlatform()
): boolean {
  return isEditableTarget(event.target ?? null) && keyTypesOrEditsText(event, platform);
}

/**
 * A zoom chord (Zoom In, Zoom Out, Actual Size) pressed while typing in a text field: an atom or
 * bracket label editor, a text box, a table cell or any other text input. Typing must never zoom.
 * The registry already ignores text targets, but on macOS WebKit hands a key the page leaves
 * unclaimed to the native menu's key equivalent, which would zoom anyway, so the document window
 * claims these chords (preventDefault) without acting on them. Resolved without the target filter,
 * so the user's own keys for these commands count.
 *
 * A key that belongs to the field (`isTextFieldKey`: a bare key, Shift or Alt with one, an arrow) is
 * never claimed, whatever the user assigned it to: the field must receive it. Such a zoom key never
 * gets a native accelerator either, so there is nothing to keep from the menu.
 */
export function isZoomChordInTextField(
  event: Pick<KeyboardEventLike, "key" | "code" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "defaultPrevented" | "target">,
  registry: ShortcutRegistry,
  platform: ShortcutPlatform = detectDesktopShortcutPlatform()
): boolean {
  if (event.defaultPrevented || !isEditableTarget(event.target ?? null) || isTextFieldKey(event, platform)) return false;
  const commandId = registry.resolve({
    key: event.key, code: event.code, altKey: event.altKey, ctrlKey: event.ctrlKey,
    metaKey: event.metaKey, shiftKey: event.shiftKey
  });
  return commandId !== undefined && ZOOM_CHORD_COMMAND_IDS.has(commandId);
}

/** The DOM event the native View menu's zoom items arrive on off macOS. Mirrors
 * `DOM_ZOOM_MENU_COMMAND_EVENT` in src-tauri/src/lib.rs. */
export const ZOOM_MENU_TEXT_GUARDED_EVENT = "chemdraft:native-zoom-menu-command";

/**
 * Run View ▸ Zoom In, Zoom Out and Actual Size from the native menu, unless a text field in this
 * window has focus. Off macOS a menu accelerator can fire before the webview sees the key (Windows
 * translates accelerators in the app's message loop), so `isZoomChordInTextField` never gets to
 * claim the chord; Rust sends these items here instead of the ordinary command event
 * (`zoom_menu_command_respects_text_focus`). A click on the item while a field has focus is dropped
 * too: the menu cannot tell a click from its accelerator. Anything but a zoom command is ignored.
 */
export function installTextGuardedZoomMenuCommands(
  run: (commandId: string) => void,
  target: Window = window
): () => void {
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<{ commandId?: unknown } | null | undefined>).detail;
    const commandId = detail?.commandId;
    if (typeof commandId !== "string" || !ZOOM_CHORD_COMMAND_IDS.has(commandId)) return;
    if (isEditableTarget(target.document.activeElement)) return;
    run(commandId);
  };
  target.addEventListener(ZOOM_MENU_TEXT_GUARDED_EVENT, listener);
  return () => target.removeEventListener(ZOOM_MENU_TEXT_GUARDED_EVENT, listener);
}

export function commandPlatformAlternates(commandId: string, platform: ShortcutPlatform): string[] {
  return PLATFORM_ALTERNATE_SHORTCUTS.filter(shortcut => shortcut.commandId === commandId && (shortcut.platform ?? platform) === platform)
    .map(shortcut => shortcut.keys.join("+"));
}

function isHoverOnlyShortcutCommand(id: string): boolean {
  return id.startsWith("atom.") || id.startsWith("bond.");
}

export function detectDesktopShortcutPlatform(): ShortcutPlatform {
  return detectShortcutPlatform();
}

export function defaultClipboardShortcut(event: KeyboardEventLike, platform: ShortcutPlatform = detectDesktopShortcutPlatform()): string | undefined {
  const main = platform === "macos" ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!main || event.altKey || event.shiftKey) return undefined;
  switch (event.key.toLowerCase()) {
    case "c": return "clipboard.copy";
    case "x": return "clipboard.cut";
    case "v": return "clipboard.paste";
    default: return undefined;
  }
}
