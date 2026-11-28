import {
  withYieldedDefaults, type ShortcutAction, type ShortcutOverrides, type ShortcutPlatform
} from "@chemdraft/shortcut-engine";
import { keyboardShortcutActions } from "./customKeyboardShortcuts";
import { detectDesktopShortcutPlatform } from "./keyboardShortcuts";

const actionsByPlatform = new Map<ShortcutPlatform, readonly ShortcutAction[]>();

/**
 * The user's custom keys as the windows bind, label and show them. The only difference from the
 * user's own map: a yielding default (`YIELDING_DEFAULT_SHORTCUTS`, the 1.2.3 zoom keys Cmd/Ctrl+=,
 * - and 0) is unassigned while a key the user saved for another command in the catalog holds its
 * chord (`withYieldedDefaults`). So a saved Cmd/Ctrl+0 for Show Rulers keeps toggling rulers, and
 * Actual Size shows Unassigned until that key moves.
 *
 * Use the result for the shortcut registry, the menus and their labels; save only the user's own
 * map. Returns the argument itself when nothing gives way.
 */
export function effectiveShortcutOverrides(
  overrides: ShortcutOverrides | undefined,
  platform: ShortcutPlatform = detectDesktopShortcutPlatform()
): ShortcutOverrides | undefined {
  if (!overrides?.commands || !Object.keys(overrides.commands).length) return overrides;
  let actions = actionsByPlatform.get(platform);
  if (!actions) {
    actions = keyboardShortcutActions(platform);
    actionsByPlatform.set(platform, actions);
  }
  return withYieldedDefaults(actions, overrides, platform);
}
