import { createEmptyDocument } from "@chemdraft/chem-core";
import {
  editShortcut, keyFromCode, normalizeShortcut, parseShortcutDisplay, recordedHoverKeyFromEvent, reservedShortcutReason,
  type ShortcutAction, type ShortcutOverrides, type ShortcutPlatform, type ShortcutScope
} from "@chemdraft/shortcut-engine";
import { buildAppMenuModel, flattenAppMenuCommands } from "./appMenu";
import { ZOOM_MENU_COMMAND_IDS } from "./documentZoom";
import { allShellCommands, createLayerActions, createQuickActions } from "./commands";
import { withStandaloneDrawingToolCommands } from "./drawingTools";
import { DEFAULT_COMMAND_SHORTCUT_OVERRIDES, YIELDING_DEFAULT_SHORTCUTS, defaultHoverShortcuts } from "./keybindingScheme";
import { commandPlatformAlternates, createMainWindowShortcutCommands, detectDesktopShortcutPlatform, keyTypesOrEditsText } from "./keyboardShortcuts";
import { getToolsetCommandSpecs } from "./toolsets";

function baseMenu(platform: ShortcutPlatform) {
  return flattenAppMenuCommands(buildAppMenuModel({
    rulersVisible: true, crosshairsVisible: true, canUndo: true, canRedo: true,
    hasSelection: true, hasSelectedMolecule: true, toolbars: [], platform
  }));
}

/**
 * Every row Preferences > Keyboard lists: each command with a key in the built-in set, each command
 * the set leaves without a key (`null` in DEFAULT_COMMAND_SHORTCUT_OVERRIDES: eraser, lasso and
 * others, so the user can still give them one), the platform-owned menu actions, and the hover keys.
 */
export function keyboardShortcutActions(
  platform: ShortcutPlatform = detectDesktopShortcutPlatform()
): ShortcutAction[] {
  const document = createEmptyDocument();
  const state = {
    quickActions: createQuickActions(document, undefined),
    layerActions: createLayerActions(document),
    toolCommandSpecs: withStandaloneDrawingToolCommands(getToolsetCommandSpecs())
  };
  const known = new Map(allShellCommands(document).map(command => [command.id, command]));
  const commands = createMainWindowShortcutCommands(state);
  const unbound = new Set(Object.entries(DEFAULT_COMMAND_SHORTCUT_OVERRIDES).filter(([, key]) => key === null).map(([id]) => id));
  const commandIds = new Set(commands.filter(command => command.shortcut || command.defaultShortcut || unbound.has(command.id))
    .map(command => command.id));
  const menu = new Map(baseMenu(platform).map(item => [item.commandId, item]));
  const rows: ShortcutAction[] = [...commandIds].flatMap(id => {
    const matching = commands.filter(command => command.id === id);
    if (!matching.length) return [];
    const defaults = [...new Set(matching.map(command => command.shortcut ?? command.defaultShortcut).filter((key): key is string => !!key))];
    if (defaults.length) defaults.push(...commandPlatformAlternates(id, platform));
    const yieldingDefaults = defaults.filter(key => key === YIELDING_DEFAULT_SHORTCUTS[id]);
    return [{
      id, scope: "commands", title: menu.get(id)?.label ?? matching[0].title, defaults,
      ...(yieldingDefaults.length ? { yieldingDefaults } : {}),
      lockedReason: id === "document.closeTab" ? "Reserved for Close Window." : undefined
    }];
  });
  // The native Window and application menus also expose platform-owned actions.
  const systemActions = platform === "macos" ? [
    ["app.quit", "Quit ChemDraft", "Mod+Q"],
    ["app.hide", "Hide ChemDraft", "Mod+H"],
    ["app.hideOthers", "Hide Others", "Alt+Mod+H"],
    ["app.fullScreen", "Toggle Full Screen", "Ctrl+Mod+F"]
  ] : [["app.closeWindow", "Close Window", "Alt+F4"]];
  if (platform !== "linux") systemActions.push(["app.minimize", "Minimize Window", "Mod+M"]);
  for (const [id, title, key] of systemActions) {
    rows.push({ id, title, scope: "commands", defaults: [key], lockedReason: "Reserved by the system menu." });
  }
  for (const scope of ["atom", "bond"] as const) {
    const byCommand = new Map<string, string[]>();
    for (const [key, id] of Object.entries(defaultHoverShortcuts(scope))) {
      byCommand.set(id, [...(byCommand.get(id) ?? []), key]);
    }
    for (const [id, defaults] of byCommand) {
      rows.push({ id, scope, title: known.get(id)?.title ?? id, defaults });
    }
  }
  return rows.sort((a, b) => a.title.localeCompare(b.title));
}

/**
 * Carry custom keys from the retired preset (`overrides.chemdraft`) into the one built-in set, for
 * the one-time move in shortcutDefaultMigration.ts. Conflicts follow the rule Preferences > Keyboard
 * applies to an assignment (`editShortcut`): a key is kept only when no other command in the set
 * already uses it, counting the set's own keys, the user's existing custom keys for the set, and keys
 * carried over before it. Dropped, never forced:
 *   - a key another command already uses, or a reserved one (F5 and Cmd/Ctrl+R included);
 *   - a key for a command the set does not list (a hover action it has no table entry for), or a
 *     locked system action;
 *   - a cleared entry (no keys): it removed one of the old preset's keys, which the set does not have.
 * A command the user already customized in the set keeps that customization. A yielding default
 * (`YIELDING_DEFAULT_SHORTCUTS`: the 1.2.3 zoom keys) never makes a key drop: the carried key is the
 * user's, so the default gives way to it on read instead. Never throws.
 */
export function mergeLegacyShortcutOverrides(
  legacy: ShortcutOverrides | undefined,
  current: ShortcutOverrides | undefined,
  platform: ShortcutPlatform = detectDesktopShortcutPlatform()
): { overrides: ShortcutOverrides; kept: number; dropped: number } {
  let overrides: ShortcutOverrides = { ...current };
  let kept = 0;
  let dropped = 0;
  const actions = keyboardShortcutActions(platform);
  // The conflict check below sees each yielding default as already given way, since a key carried
  // over becomes a saved key and wins over it.
  const checked = actions.map(row => row.yieldingDefaults?.length
    ? { ...row, defaults: row.defaults.filter(key => !row.yieldingDefaults?.includes(key)), yieldingDefaults: undefined }
    : row);
  for (const scope of ["commands", "atom", "bond"] as const satisfies readonly ShortcutScope[]) {
    for (const [id, keys] of Object.entries(legacy?.[scope] ?? {})) {
      if (!Array.isArray(keys) || !keys.length || Object.hasOwn(current?.[scope] ?? {}, id)) continue;
      const action = actions.find(row => row.id === id && row.scope === scope);
      const checkedAction = checked.find(row => row.id === id && row.scope === scope);
      const accepted: string[] = [];
      for (const key of keys) {
        let accept = false;
        try {
          accept = !!checkedAction && typeof key === "string" && !accepted.includes(key) &&
            editShortcut(checked, overrides, checkedAction, { kind: "assign", key }, platform).kind === "updated";
        } catch {
          // A key the engine cannot parse is dropped like a conflicting one.
        }
        if (accept) accepted.push(key); else dropped += 1;
      }
      kept += accepted.length;
      const isDefault = !!action && accepted.length === action.defaults.length &&
        accepted.every((key, index) => key === action.defaults[index]);
      if (accepted.length && !isDefault) overrides = { ...overrides, [scope]: { ...overrides[scope], [id]: accepted } };
    }
  }
  return { overrides, kept, dropped };
}

/**
 * Combine two stored copies of the user's custom keys for the set, entry by entry, for
 * shortcutDefaultMigration.ts: `primary` (the native preferences file's) and `secondary` (the webview
 * cache's). Every `primary` entry is kept as it is. An entry only `secondary` has is added unless one
 * of its keys is reserved, the command is a locked system action, or one of its keys is on a chord
 * another SAVED key holds (a `primary` entry, or a `secondary` entry added before it). Defaults never
 * reject a saved key: a yielding default (the 1.2.3 zoom keys) gives way to it on read
 * (`withYieldedDefaults`), so a cache-only Cmd/Ctrl+0 for Show Rulers survives the new Actual Size
 * default. A command's own yielding-default chord claims nothing, so it never rejects another entry
 * either, and a key that is the command's own default never collides. Cleared entries (no keys)
 * never collide, and entries for commands this platform does not list are kept as stored. Never
 * throws.
 */
export function mergeStoredShortcutOverrides(
  primary: ShortcutOverrides | undefined,
  secondary: ShortcutOverrides | undefined,
  platform: ShortcutPlatform = detectDesktopShortcutPlatform()
): { overrides: ShortcutOverrides; dropped: number } {
  const scopes = ["commands", "atom", "bond"] as const satisfies readonly ShortcutScope[];
  const overrides: Record<ShortcutScope, Record<string, readonly string[]>> = {
    commands: { ...primary?.commands }, atom: { ...primary?.atom }, bond: { ...primary?.bond }
  };
  const added: { scope: ShortcutScope; id: string; keys: readonly string[] }[] = [];
  for (const scope of scopes) {
    for (const [id, keys] of Object.entries(secondary?.[scope] ?? {})) {
      if (Object.hasOwn(overrides[scope], id) || !Array.isArray(keys)) continue;
      added.push({ scope, id, keys });
    }
  }
  let dropped = 0;
  if (added.length) {
    let actions: ShortcutAction[] | undefined;
    try {
      actions = keyboardShortcutActions(platform);
    } catch {
      // Without the set's table nothing can be checked; the entries stay as stored.
    }
    for (const { scope, id, keys } of added) {
      const action = actions?.find(row => row.id === id && row.scope === scope);
      if (actions && action && savedEntryCollides(actions, overrides, action, keys, platform)) {
        dropped += 1;
        continue;
      }
      overrides[scope][id] = keys;
    }
  }
  const result: ShortcutOverrides = {};
  for (const scope of scopes) {
    if (Object.keys(overrides[scope]).length) result[scope] = overrides[scope];
  }
  return { overrides: result, dropped };
}

/**
 * Whether saving `keys` for `action` would collide with the keys already SAVED in `saved` (never
 * with defaults): by the rule Preferences > Keyboard applies, run against a table in which every
 * command's keys are its saved ones and nothing else. A reserved key or a locked action collides.
 */
function savedEntryCollides(
  actions: readonly ShortcutAction[],
  saved: ShortcutOverrides,
  action: ShortcutAction,
  keys: readonly string[],
  platform: ShortcutPlatform
): boolean {
  if (action.lockedReason) return true;
  if (!keys.length) return false;
  // Defaults are out of the comparison: a row the user never customized holds no keys here. A
  // command's own yielding default is out of it too: it gives way on read and claims nothing.
  const savedOnly = actions.map(row => {
    const own = saved[row.scope]?.[row.id];
    const yielding = row.yieldingDefaults ?? [];
    return { ...row, defaults: (own ?? []).filter(key => !yielding.includes(key)), yieldingDefaults: undefined };
  });
  const candidate = savedOnly.find(row => row.id === action.id && row.scope === action.scope) ?? action;
  const withoutSaved: ShortcutOverrides = {};
  return keys.some(key => {
    if (typeof key !== "string") return true;
    // The command's own default is its key anyway (and a yielding one claims nothing).
    if (action.defaults.includes(key)) return false;
    try {
      return editShortcut(savedOnly, withoutSaved, candidate, { kind: "assign", key }, platform).kind !== "updated";
    } catch {
      return true;
    }
  });
}

/** Use TanStack's default chord for commands. Capture the exact hover character from the same press. */
export function capturedShortcut(
  hotkey: string,
  event: KeyboardEvent,
  scope: ShortcutAction["scope"],
  platform: ShortcutPlatform = detectDesktopShortcutPlatform()
): { key: string } | { reason: string } {
  const tokens = parseShortcutDisplay(hotkey);
  const physical = /^\[(\w+)\]$/.exec(tokens.at(-1) ?? "")?.[1];
  if (physical) tokens[tokens.length - 1] = keyFromCode(physical) ?? event.key;
  if (tokens.at(-1) === " ") tokens[tokens.length - 1] = "Space";
  const reason = reservedShortcutReason(tokens, platform);
  if (reason) return { reason };
  if (scope !== "commands") {
    if (event.metaKey || event.ctrlKey || event.altKey) return { reason: "Use a single key, with Shift if needed, for hover actions." };
    // Shift+= is the + key, even when the event reports the unshifted legend "=".
    const key = recordedHoverKeyFromEvent(event);
    return key.length === 1 ? { key } : { reason: "Use a letter, number, or symbol for hover actions." };
  }
  const key = tokens.at(-1) ?? "";
  if (!/^(?:[ -~]|F(?:[1-9]|1[0-9]|2[0-4])|Space|Arrow(?:Down|Left|Right|Up)|Enter|Tab|Backspace|Delete|Home|End|Insert|Page(?:Down|Up))$/i.test(key)) {
    return { reason: "This key is unavailable for shortcuts." };
  }
  return { key: tokens.join("+") };
}

const ZOOM_MENU_IDS: ReadonlySet<string> = new Set(ZOOM_MENU_COMMAND_IDS);

/**
 * The native menu accelerators for the user's keys in effect (`effectiveShortcutOverrides`), by
 * command: a chord, or `null` for an item that takes no accelerator. A command left out keeps the
 * menu's built-in accelerator.
 *
 * Zoom In, Zoom Out and Actual Size get an accelerator only for a key that cannot type or edit text
 * (`keyTypesOrEditsText`: it needs Cmd/Ctrl, is not AltGr's Ctrl+Alt off macOS, and is not an arrow
 * or other caret key): their first such key, or none. Any other key the user gave them (a bare key,
 * Shift or Alt with one, an arrow) is handled by the webview alone, behind the text-field test
 * (`isTextFieldKey`), because Windows translates a menu accelerator before the webview sees the key
 * and would eat the character typed in a text field. lib.rs `zoom_menu_shortcut` applies the same
 * rule to whatever it is sent.
 */
export function nativeMenuShortcutOverrides(
  overrides: ShortcutOverrides | undefined,
  platform: ShortcutPlatform = detectDesktopShortcutPlatform()
): Record<string, string | null> {
  const accelerator = (commandId: string, key: string) => {
    const shortcut = normalizeShortcut({ commandId, keys: parseShortcutDisplay(key) }, platform);
    const has = (modifier: typeof shortcut.modifiers[number]) => shortcut.modifiers.includes(modifier);
    return {
      typesText: keyTypesOrEditsText({ key: shortcut.key, metaKey: has("Meta"), ctrlKey: has("Ctrl"), altKey: has("Alt") }, platform),
      chord: [...shortcut.modifiers.map(modifier => modifier === "Meta" ? "Cmd" : modifier), shortcut.key === " " ? "Space" : shortcut.key].join("+")
    };
  };
  return Object.fromEntries(baseMenu(platform).flatMap<[string, string | null]>(({ commandId, accelerator: builtIn }) => {
    const keys = overrides?.commands?.[commandId];
    if (!builtIn || !keys) return [];
    if (!ZOOM_MENU_IDS.has(commandId)) return [[commandId, keys.length ? accelerator(commandId, keys[0]).chord : null]];
    const safe = keys.map(key => accelerator(commandId, key)).find(candidate => !candidate.typesText);
    return [[commandId, safe?.chord ?? null]];
  }));
}
