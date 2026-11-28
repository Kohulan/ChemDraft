import {
  createShortcutRegistry,
  detectShortcutPlatform,
  normalizeShortcut,
  parseShortcutDisplay,
  shortcutChord,
  unshiftedShortcutKey,
  type KeyboardEventLike,
  type ShortcutPlatform
} from "./index";

export type ShortcutScope = "commands" | "atom" | "bond";
export type ShortcutOverrides = Partial<Record<ShortcutScope, Readonly<Record<string, readonly string[]>>>>;

export interface ShortcutAction {
  id: string;
  title: string;
  scope: ShortcutScope;
  defaults: readonly string[];
  /**
   * Defaults (a subset of `defaults`, commands scope only) added in a later release, which give way
   * to the user's existing keys: each is unassigned while a key the user saved for another command
   * holds its chord (`withYieldedDefaults`). Every other default is a plain default.
   */
  yieldingDefaults?: readonly string[];
  lockedReason?: string;
}

export function actionShortcutKeys(action: ShortcutAction, overrides: ShortcutOverrides = {}): readonly string[] {
  return overrides[action.scope]?.[action.id] ?? action.defaults;
}

/**
 * Use the physical letter for hover actions, with Shift as the only case selector: the same
 * physical key fires the same hover letter regardless of layout or Caps Lock (Dvorak "." on KeyE
 * is still "e", AZERTY "," on KeyM is still "m"). The one exception is the two charge keys: when
 * the event's key is exactly "+" or "-" it is returned as typed. macOS reports Unicode-typed text
 * (an injected "+") with the placeholder code KeyA, which must not turn "+" into "a". No real
 * layout puts "+" or "-" on a letter-position key (Dvorak, Colemak, AZERTY, QWERTZ, Nordic, Swiss
 * and JIS all keep them on Equal, Minus, BracketRight, Slash, Digit or numpad codes), so this
 * changes nothing for physical keyboards. All other punctuation on a letter code keeps the
 * KeyA-KeyZ mapping.
 */
export function hoverKeyFromEvent(event: Pick<KeyboardEventLike, "key" | "code" | "shiftKey">): string {
  if (event.key === "+" || event.key === "-") return event.key;
  const letter = /^Key([A-Z])$/.exec(event.code ?? "")?.[1];
  return letter ? (event.shiftKey ? letter : letter.toLowerCase()) : event.key;
}

/**
 * The hover key a Shift+= press stands for when the event reports the unshifted legend. Some macOS
 * input paths (and automation) deliver Shift+= as key "=" with Shift held; the global chord engine
 * folds +/= and drops Shift, but hover tables keep literal characters, so that press means "+".
 * Only the physical Equal key (code "Equal") or code "NumpadEqual" with Shift alone qualifies, as an
 * allow-list. NumpadEqual is how automation tools inject Shift+=; it also means a physical keypad
 * Shift+= (key "=", code NumpadEqual) charges like "+", a deliberate, documented alias, since the
 * code cannot tell automation from a real keypad. Everything else is untouched: bare "=", numpad +,
 * layouts that report "+" directly, layouts where Shift+0 types "=" (German, Nordic: code Digit0),
 * and Cmd/Ctrl+= zoom.
 *
 * Known limitation: a layout whose Shift+Equal genuinely types "=" (for example macOS Sindhi or
 * Cherokee-QWERTY) is treated as "+" for hover actions. Literal "=" bindings still win because the
 * literal key is tried first.
 */
export function shiftedHoverKeyAlternate(
  event: Pick<KeyboardEventLike, "key" | "code" | "shiftKey" | "ctrlKey" | "altKey" | "metaKey">
): string | undefined {
  return event.key === "=" && (event.code === "Equal" || event.code === "NumpadEqual") && event.shiftKey &&
    !event.ctrlKey && !event.altKey && !event.metaKey ? "+" : undefined;
}

/**
 * Resolve a hover key against a hover lookup: the literal key first, then (only if that misses) the
 * shifted alternate. Remapped or cleared bindings are respected because both go through `lookup`.
 */
export function resolveHoverKey<T>(
  event: Pick<KeyboardEventLike, "key" | "code" | "shiftKey" | "ctrlKey" | "altKey" | "metaKey">,
  lookup: (key: string) => T | undefined
): { key: string; match: T | undefined } {
  const key = hoverKeyFromEvent(event);
  const match = lookup(key);
  if (match !== undefined) return { key, match };
  const alternate = shiftedHoverKeyAlternate(event);
  const alternateMatch = alternate === undefined ? undefined : lookup(alternate);
  return alternate !== undefined && alternateMatch !== undefined ? { key: alternate, match: alternateMatch } : { key, match };
}

/** The character a hover-shortcut recorder stores for a press: Shift+= is recorded as "+". */
export function recordedHoverKeyFromEvent(
  event: Pick<KeyboardEventLike, "key" | "code" | "shiftKey" | "ctrlKey" | "altKey" | "metaKey">
): string {
  return shiftedHoverKeyAlternate(event) ?? hoverKeyFromEvent(event);
}

/** Apply overrides to a hover scope while retaining literal case and punctuation. */
export function createHoverShortcutRegistry(
  defaults: Readonly<Record<string, string>>,
  overrides?: Readonly<Record<string, readonly string[]>>
): ReadonlyMap<string, string> {
  const known = new Set(Object.values(defaults));
  const entries = Object.entries(defaults).filter(([, id]) => !Object.hasOwn(overrides ?? {}, id));
  for (const [id, keys] of Object.entries(overrides ?? {})) {
    if (known.has(id)) entries.push(...keys.map(key => [key, id] as [string, string]));
  }
  const registry = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const [key, id] of entries) {
    if (registry.has(key) && registry.get(key) !== id) ambiguous.add(key);
    registry.set(key, id);
  }
  for (const key of ambiguous) registry.delete(key);
  return registry;
}

function keysForScope(key: string, scope: ShortcutScope): string[] {
  if (scope === "commands") return parseShortcutDisplay(key);
  return /^[A-Z]$/.test(key) || unshiftedShortcutKey(key) ? ["Shift", key] : [key === " " ? "Space" : key];
}

export function reservedShortcutReason(
  keys: readonly string[],
  platform: ShortcutPlatform = detectShortcutPlatform()
): string | undefined {
  if (!keys.length) return "Press a single key or key combination.";
  const { key, modifiers } = normalizeShortcut({ commandId: "candidate", keys }, platform);
  const has = (modifier: typeof modifiers[number]) => modifiers.includes(modifier);
  const main = has(platform === "macos" ? "Meta" : "Ctrl");
  if (key === "f5" || key === "browserrefresh" ||
      (key === "r" && (main || has("Ctrl")) && !has("Alt"))) {
    return "Reserved to prevent the webview from reloading.";
  }
  if (main && (key === "q" || key === "w")) return "Reserved for Quit and Close Window.";
  if (key === "escape" || (key === "tab" && modifiers.every(modifier => modifier === "Shift"))) {
    return "Reserved for canceling or moving keyboard focus.";
  }
  const macReserved = (main && !has("Ctrl") && (
    (["tab", "`"].includes(key) && !has("Alt")) ||
    (!has("Shift") && (key === " " || key === "h" || (key === "m" && !has("Alt")))) ||
    (has("Shift") && ["3", "4", "5", "6"].includes(key))
  )) || (main && has("Ctrl") && !has("Alt") && !has("Shift") && key === "f") ||
    (has("Ctrl") && ["arrowup", "arrowdown", "arrowleft", "arrowright", " "].includes(key));
  const otherReserved = has("Meta") || (has("Alt") && ["f4", "tab", "escape", " "].includes(key)) ||
    (has("Ctrl") && (key === "escape" || (has("Alt") && key === "delete")));
  if (["capslock", "numlock", "scrolllock", "printscreen", "contextmenu"].includes(key) ||
      (platform === "macos" ? macReserved : otherReserved)) return "Reserved by the operating system.";
  return undefined;
}

function chordForKey(id: string, key: string, scope: ShortcutScope, platform: ShortcutPlatform): string | undefined {
  try {
    return shortcutChord(normalizeShortcut({ commandId: id, keys: keysForScope(key, scope) }, platform));
  } catch {
    return undefined; // A key the engine cannot parse claims nothing.
  }
}

/** The chords of an action's `yieldingDefaults`. */
function yieldingChords(action: ShortcutAction, platform: ShortcutPlatform): ReadonlySet<string> {
  if (action.scope !== "commands" || action.lockedReason || !action.yieldingDefaults?.length) return new Set();
  return new Set(action.yieldingDefaults.flatMap(key => chordForKey(action.id, key, action.scope, platform) ?? []));
}

/**
 * The chords the user's saved command keys hold: every key saved for a command `actions` lists,
 * except a key on one of that command's own yielding-default chords (which never takes a chord from
 * anyone). A key saved for a command the catalog no longer has (a retired id) runs nothing, so it
 * holds nothing either.
 */
function savedCommandChords(
  actions: readonly ShortcutAction[],
  saved: Readonly<Record<string, readonly string[]>>,
  platform: ShortcutPlatform
): Set<string> {
  const held = new Set<string>();
  for (const action of actions) {
    if (action.scope !== "commands" || !Object.hasOwn(saved, action.id)) continue;
    const keys = saved[action.id];
    if (!Array.isArray(keys)) continue;
    const own = yieldingChords(action, platform);
    for (const key of keys) {
      const chord = typeof key === "string" ? chordForKey(action.id, key, "commands", platform) : undefined;
      if (chord && !own.has(chord)) held.add(chord);
    }
  }
  return held;
}

/**
 * The keys in effect once each yielding default has given way. A yielding default (a key a later
 * release added as a default, `ShortcutAction.yieldingDefaults`) is unassigned for as long as a key
 * the user saved for another live command holds its chord, and comes back once it does not: the
 * user's existing key always wins, and nothing the user saved is changed. A key the user saved on a
 * yielding chord for the yielding command itself counts as that default (Preferences keeps it there
 * after a Replace that took the command's other key), so it gives way the same way.
 *
 * Computed on read, never stored: callers bind, label and show the result and keep saving the
 * user's own map. Only commands with `yieldingDefaults` change; every other key is left exactly as
 * it is. Returns `overrides` itself when nothing gives way.
 */
export function withYieldedDefaults(
  actions: readonly ShortcutAction[],
  overrides: ShortcutOverrides | undefined,
  platform: ShortcutPlatform = detectShortcutPlatform()
): ShortcutOverrides | undefined {
  const saved = overrides?.commands;
  if (!saved || !actions.some(action => action.yieldingDefaults?.length)) return overrides;
  const held = savedCommandChords(actions, saved, platform);
  if (!held.size) return overrides;
  let commands: Record<string, readonly string[]> | undefined;
  for (const action of actions) {
    const yielding = yieldingChords(action, platform);
    if (!yielding.size) continue;
    const keys = actionShortcutKeys(action, overrides);
    const kept = keys.filter(key => {
      const chord = chordForKey(action.id, key, "commands", platform);
      return !(chord && yielding.has(chord) && held.has(chord));
    });
    if (kept.length !== keys.length) (commands ??= { ...saved })[action.id] = kept;
  }
  return commands ? { ...overrides, commands } : overrides;
}

export type ShortcutEdit = { kind: "assign"; key: string } | { kind: "clear" } | { kind: "reset" };

export type ShortcutEditResult =
  | { kind: "updated"; overrides: ShortcutOverrides }
  | { kind: "conflict"; actions: readonly ShortcutAction[] }
  | { kind: "refused"; reason: string };

/** Atom and bond are mutually exclusive. A command can be shadowed by either hover scope. */
export function editShortcut(
  actions: readonly ShortcutAction[],
  overrides: ShortcutOverrides,
  action: ShortcutAction,
  edit: ShortcutEdit,
  platform: ShortcutPlatform = detectShortcutPlatform(),
  replace = false
): ShortcutEditResult {
  if (action.lockedReason) return { kind: "refused", reason: action.lockedReason };
  const keys = edit.kind === "reset" ? action.defaults : edit.kind === "assign" ? [edit.key] : [];
  if (edit.kind === "assign") {
    const reason = reservedShortcutReason(keysForScope(edit.key, action.scope), platform);
    if (reason) return { kind: "refused", reason };
  }
  // Other rows hold the keys in effect: a yielding default that has given way to another command's
  // saved key claims nothing. The edited command's own saved keys are being replaced, so they make
  // nothing give way.
  const { [action.id]: _replaced, ...otherSaved } = overrides[action.scope] ?? {};
  const effective = withYieldedDefaults(actions, { ...overrides, [action.scope]: otherSaved }, platform) ?? {};
  const rows = actions.filter(other => (other.id !== action.id || other.scope !== action.scope) &&
    (other.scope === action.scope || other.scope === "commands" || action.scope === "commands") &&
    // Defaults can overlap by design. Reset only collides with an explicit customization.
    (edit.kind !== "reset" || Object.hasOwn(overrides[other.scope] ?? {}, other.id)));
  const bindings = (row: ShortcutAction, rowKeys: readonly string[], commandId: string) => rowKeys.map(key => ({
    commandId, keys: keysForScope(key, row.scope)
  }));
  const candidateId = "candidate";
  const conflicts = createShortcutRegistry([
    ...bindings(action, keys, candidateId),
    ...rows.flatMap((row, index) => bindings(row, actionShortcutKeys(row, effective), String(index)))
  ], { platform }).conflicts().filter(conflict => conflict.commandIds.includes(candidateId));
  const conflictingRows = rows.filter((_, index) => conflicts.some(conflict => conflict.commandIds.includes(String(index))));
  const locked = conflictingRows.find(row => row.lockedReason);
  if (locked?.lockedReason) return { kind: "refused", reason: locked.lockedReason };
  if (conflictingRows.length && !replace) return { kind: "conflict", actions: conflictingRows };

  const sameKeys = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((key, i) => key === b[i]);
  // The edited command ends up with these keys saved (an edit back to its defaults saves nothing).
  const savesKeys = edit.kind === "assign" && !sameKeys(keys, action.defaults);
  const next = { ...overrides };
  rows.forEach((row, index) => {
    const taken = new Set(conflicts.filter(conflict => conflict.commandIds.includes(String(index))).map(conflict => conflict.chord));
    if (!taken.size) return;
    // Only what the user chose is saved: the row loses the chords the edit takes, counted from its
    // own keys (saved or default), not from the keys in effect, so a default that has only given way
    // for now is never saved as removed. A yielding default on a chord the edited command now saves
    // stays too: it gives way on read, and comes back once that key moves.
    const own = yieldingChords(row, platform);
    const remaining = actionShortcutKeys(row, overrides).filter(key => {
      const chord = chordForKey(row.id, key, row.scope, platform);
      return !chord || !taken.has(chord) || (savesKeys && own.has(chord));
    });
    const scopeRows = { ...next[row.scope] };
    if (sameKeys(remaining, row.defaults)) delete scopeRows[row.id];
    else scopeRows[row.id] = remaining;
    next[row.scope] = scopeRows;
  });
  const scope = { ...next[action.scope] };
  if (edit.kind === "reset" || sameKeys(keys, action.defaults)) {
    delete scope[action.id];
  } else {
    scope[action.id] = keys;
  }
  next[action.scope] = scope;
  return { kind: "updated", overrides: next };
}
