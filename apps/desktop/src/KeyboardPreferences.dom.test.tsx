// @vitest-environment jsdom
// 1.2.3 RC9: a default that yields to a key the user saved on the same chord is unbound in the windows
// (keybindingPrecedence.ts), but Preferences > Keyboard still showed it on that chord. The row now shows
// the keys in effect, so a yielded default reads as unassigned, like any unbound command.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShortcutOverrides } from "@chemdraft/shortcut-engine";
import { KeyboardPreferences } from "./KeyboardPreferences";
import { formatShortcutLabel } from "./toolsets";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// The rows are under test, not key recording; the recorder is stubbed so no React context is needed.
vi.mock("@tanstack/react-hotkeys", () => ({
  useHotkeyRecorder: () => ({ startRecording: vi.fn(), cancelRecording: vi.fn() })
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const shortcutButton = (title: string) =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="Change shortcut for ${title} (Command)"]`)!;

describe.each(["macos", "windows"] as const)("Preferences > Keyboard on %s", platform => {
  it("shows a default that yields to a saved key on its chord as unassigned", () => {
    const overrides: ShortcutOverrides = { commands: { "view.toggleRulers": ["Cmd+0"] } };
    act(() => root.render(<KeyboardPreferences platform={platform} overrides={overrides} onUpdate={vi.fn(async () => {})} />));
    const chord = formatShortcutLabel("Cmd+0", platform);
    expect(chord).toBeTruthy();
    expect(shortcutButton("Actual Size").textContent).toBe("Unassigned");
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Clear Actual Size"]')!.disabled).toBe(true);
    expect(shortcutButton("Show Rulers").textContent).toBe(chord);
  });

  it("shows the default again when no saved key takes its chord", () => {
    act(() => root.render(<KeyboardPreferences platform={platform} overrides={{}} onUpdate={vi.fn(async () => {})} />));
    expect(shortcutButton("Actual Size").textContent).toBe(formatShortcutLabel("Cmd+0", platform));
  });
});
