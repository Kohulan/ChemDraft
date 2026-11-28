import {
  withSavedShortcutsWinning, type ShortcutAction, type ShortcutOverrides, type ShortcutPlatform
} from "@chemdraft/shortcut-engine";
import { keyboardShortcutActions } from "./customKeyboardShortcuts";
import { detectDesktopShortcutPlatform } from "./keyboardShortcuts";

const actionsByPlatform = new Map<ShortcutPlatform, readonly ShortcutAction[]>();

/**
 * The user's custom keys as the windows bind and show them: a key the user saved wins over a
 * built-in default on the same chord, and that default is left unbound
 * (`withSavedShortcutsWinning`). This matters when a release adds a default the user had already
 * taken, as 1.2.3 did with Cmd/Ctrl+=, - and 0 for Zoom In, Zoom Out and Actual Size: without it,
 * a saved Cmd/Ctrl+0 for Show Rulers and the new Actual Size default disabled each other.
 *
 * Use the result for the shortcut registry, the menus and their labels; save only the user's own
 * map, so a yielded default comes back once the user's key moves off its chord. Returns the
 * argument itself when nothing yields.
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
  return withSavedShortcutsWinning(actions, overrides, platform);
}
