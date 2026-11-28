// @vitest-environment jsdom
// 1.2.3: View ▸ Zoom In / Zoom Out / Actual Size, on Cmd/Ctrl+= / - / 0, backed by the toolbar zoom
// widget's own commands. Before this the View menu had no zoom items (never had, through 1.2.2) and
// the set bound zoom only to the classic Shift+Cmd+> / Shift+Cmd+<, so Cmd/Ctrl+- and = did nothing.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { actionShortcutKeys, editShortcut, type ShortcutOverrides, type ShortcutPlatform } from "@chemdraft/shortcut-engine";
import { buildAppMenuModel, flattenAppMenuCommands, nativeRoutedCommandIds } from "./appMenu";
import { createLayerActions, createQuickActions } from "./commands";
import { keyboardShortcutActions, nativeMenuShortcutOverrides } from "./customKeyboardShortcuts";
import { ACTUAL_SIZE_COMMAND_ID, ZOOM_MENU_COMMAND_IDS } from "./documentZoom";
import { createPhase4Document } from "./documentWorkflow";
import { withStandaloneDrawingToolCommands } from "./drawingTools";
import { applyKeybindingSchemeToCommands } from "./keybindingScheme";
import {
  createDesktopShortcutRegistry, createMainWindowShortcutCommands, installTextGuardedZoomMenuCommands, isTextFieldKey, isZoomChordInTextField,
  keyTypesOrEditsText, ZOOM_MENU_TEXT_GUARDED_EVENT
} from "./keyboardShortcuts";
import { saveKeybindingSettings } from "./keybindingSettings";
import { effectiveShortcutOverrides } from "./keybindingPrecedence";
import { MainWindow } from "./MainWindow";
import { MemoryStorage } from "./testSupport/memoryStorage";
import { desktopToolsetRegistry, getToolsetCommandSpecs } from "./toolsets";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@scena/react-ruler", () => ({ default: () => null }));

const PLATFORMS = ["macos", "windows"] as const;
const mod = (platform: ShortcutPlatform) => platform === "macos" ? { metaKey: true } : { ctrlKey: true };

function registryFor(platform: ShortcutPlatform, overrides?: ShortcutOverrides) {
  const document = createPhase4Document("Zoom shortcuts");
  const commands = createMainWindowShortcutCommands({
    quickActions: createQuickActions(document, undefined, { canUndo: true, canRedo: true }),
    layerActions: createLayerActions(document),
    toolCommandSpecs: applyKeybindingSchemeToCommands(withStandaloneDrawingToolCommands(getToolsetCommandSpecs(desktopToolsetRegistry)))
  }, overrides, platform);
  return createDesktopShortcutRegistry(commands, { platform, includeDisabled: true, overrides });
}

/** Bare X and Alt+Left for Zoom In; Preferences took X from Bond with Replace. */
const TEXT_KEYS_ON_ZOOM: ShortcutOverrides = { commands: { "view.zoomIn": ["X", "Alt+ArrowLeft"], "tool.bond": [] } };
const TEXT_KEY_PRESSES = [{ key: "x", code: "KeyX" }, { key: "ArrowLeft", code: "ArrowLeft", altKey: true }] as const;

/** Zoom keys a user gave without Cmd/Ctrl, which Preferences > Keyboard accepts. */
const BARE_ZOOM_KEYS: ShortcutOverrides = {
  commands: { "view.zoomIn": ["="], "view.zoomOut": ["Shift+-"], [ACTUAL_SIZE_COMMAND_ID]: ["Alt+0"] }
};

function viewMenu(platform: ShortcutPlatform) {
  const sections = buildAppMenuModel({
    rulersVisible: true, crosshairsVisible: true, canUndo: true, canRedo: true,
    hasSelection: true, hasSelectedMolecule: true, toolbars: [], platform
  });
  return { sections, view: sections.find(section => section.id === "view")! };
}

describe.each(PLATFORMS)("View menu zoom items (%s)", platform => {
  it("lists Zoom In, Zoom Out and Actual Size first, on the toolbar's zoom commands", () => {
    const { sections, view } = viewMenu(platform);
    const [zoomIn, zoomOut, actualSize, separator] = view.items;
    const label = (glyph: string) => platform === "macos" ? `⌘${glyph}` : `Ctrl+${glyph}`;
    expect(zoomIn).toMatchObject({ kind: "command", commandId: "view.zoomIn", label: "Zoom In", accelerator: "Cmd+=", shortcut: label("="), enabled: true });
    expect(zoomOut).toMatchObject({ kind: "command", commandId: "view.zoomOut", label: "Zoom Out", accelerator: "Cmd+-", shortcut: label("-"), enabled: true });
    expect(actualSize).toMatchObject({ kind: "command", commandId: ACTUAL_SIZE_COMMAND_ID, label: "Actual Size", accelerator: "Cmd+0", shortcut: label("0"), enabled: true });
    expect(separator?.kind).toBe("separator");
    // Actual Size is the toolbar's own 100% preset, not a new command.
    expect(ACTUAL_SIZE_COMMAND_ID).toBe("view.zoomPercent.100");
    expect(nativeRoutedCommandIds(sections)).toEqual(expect.arrayContaining([...ZOOM_MENU_COMMAND_IDS]));
    // Each appears once in the whole menu.
    for (const id of ZOOM_MENU_COMMAND_IDS) {
      expect(flattenAppMenuCommands(sections).filter(item => item.commandId === id)).toHaveLength(1);
    }
  });

  it("dispatches the zoom commands from Cmd/Ctrl+=, +, -, 0 and the classic Magnify/Reduce chords", () => {
    const registry = registryFor(platform);
    const primary = mod(platform);
    expect(registry.resolve({ key: "=", code: "Equal", ...primary })).toBe("view.zoomIn");
    // "Cmd+plus": Shift+= reports "+" (or "=" on some input paths); both zoom in.
    expect(registry.resolve({ key: "+", code: "Equal", shiftKey: true, ...primary })).toBe("view.zoomIn");
    expect(registry.resolve({ key: "=", code: "Equal", shiftKey: true, ...primary })).toBe("view.zoomIn");
    expect(registry.resolve({ key: "-", code: "Minus", ...primary })).toBe("view.zoomOut");
    expect(registry.resolve({ key: "0", code: "Digit0", ...primary })).toBe(ACTUAL_SIZE_COMMAND_ID);
    expect(registry.resolve({ key: ">", code: "Period", shiftKey: true, ...primary })).toBe("view.zoomIn");
    expect(registry.resolve({ key: "<", code: "Comma", shiftKey: true, ...primary })).toBe("view.zoomOut");
    // The other platform's modifier does nothing, and bare keys stay with the hover table.
    const other = platform === "macos" ? { ctrlKey: true } : { metaKey: true };
    expect(registry.resolve({ key: "=", code: "Equal", ...other })).toBeUndefined();
    expect(registry.resolve({ key: "0", code: "Digit0", ...other })).toBeUndefined();
    for (const key of ["=", "+", "-", "0"]) expect(registry.resolve({ key }), key).toBeUndefined();
    expect(registry.conflicts()).toEqual([]);
  });

  it("never dispatches them inside a text field, and claims them there so the native menu cannot", () => {
    const registry = registryFor(platform);
    const fields = [
      Object.assign(document.createElement("input"), { type: "text" }),
      document.createElement("textarea"),
      Object.assign(document.createElement("input"), { type: "number" })
    ];
    const atomLabel = document.createElement("input"); atomLabel.dataset.atomLabelEditor = "true";
    const textBox = document.createElement("textarea"); textBox.className = "text-object-editor";
    const editable = document.createElement("div"); editable.setAttribute("contenteditable", "true");
    const canvas = document.createElement("div"); canvas.className = "canvas-region";
    document.body.append(...fields, atomLabel, textBox, editable, canvas);
    try {
      for (const target of [...fields, atomLabel, textBox, editable]) {
        for (const chord of [{ key: "=" }, { key: "+", shiftKey: true }, { key: "-" }, { key: "0" }, { key: ">", shiftKey: true }]) {
          const event = { ...chord, ...mod(platform), target };
          expect(registry.resolve(event), `${target.outerHTML} ${chord.key}`).toBeUndefined();
          expect(isZoomChordInTextField(event, registry), `${target.outerHTML} ${chord.key}`).toBe(true);
        }
        // Only zoom: Save and a plain "-" typed into the field are left alone.
        expect(isZoomChordInTextField({ key: "s", ...mod(platform), target }, registry)).toBe(false);
        expect(isZoomChordInTextField({ key: "-", target }, registry)).toBe(false);
      }
      expect(isZoomChordInTextField({ key: "=", ...mod(platform), target: canvas }, registry)).toBe(false);
      expect(isZoomChordInTextField({ key: "=", ...mod(platform), target: fields[0], defaultPrevented: true }, registry)).toBe(false);
    } finally {
      for (const element of [...fields, atomLabel, textBox, editable, canvas]) element.remove();
    }
  });

  it("never claims a zoom key without Cmd/Ctrl in a text field, so a bare key the user gave zoom still types", () => {
    const registry = registryFor(platform, BARE_ZOOM_KEYS);
    const canvas = document.createElement("div"); canvas.className = "canvas-region";
    const field = Object.assign(document.createElement("input"), { type: "text" });
    const textBox = document.createElement("textarea"); textBox.className = "text-object-editor";
    document.body.append(canvas, field, textBox);
    try {
      const presses = [
        [{ key: "=", code: "Equal" }, "view.zoomIn"],
        [{ key: "_", code: "Minus", shiftKey: true }, "view.zoomOut"],
        [{ key: "0", code: "Digit0", altKey: true }, ACTUAL_SIZE_COMMAND_ID]
      ] as const;
      for (const [press, command] of presses) {
        // The user's keys do zoom from the canvas ...
        expect(registry.resolve({ ...press, target: canvas }), press.key).toBe(command);
        for (const target of [field, textBox]) {
          // ... but are typed, never claimed, in a text field.
          expect(isZoomChordInTextField({ ...press, target }, registry), `${target.tagName} ${press.key}`).toBe(false);
          expect(registry.resolve({ ...press, target }), `${target.tagName} ${press.key}`).toBeUndefined();
        }
      }
    } finally {
      for (const element of [canvas, field, textBox]) element.remove();
    }
  });

  it("leaves every key that types or edits text to a focused field, whatever the user gave it", () => {
    const registry = registryFor(platform, effectiveShortcutOverrides(TEXT_KEYS_ON_ZOOM, platform));
    const canvas = document.createElement("div"); canvas.className = "canvas-region";
    const field = Object.assign(document.createElement("input"), { type: "number" });
    const textBox = document.createElement("textarea"); textBox.className = "text-object-editor";
    document.body.append(canvas, field, textBox);
    try {
      for (const press of TEXT_KEY_PRESSES) {
        expect(registry.resolve({ ...press, target: canvas }), press.key).toBe("view.zoomIn");
        expect(isTextFieldKey({ ...press, target: canvas }, platform), press.key).toBe(false);
        for (const target of [field, textBox]) {
          expect(isTextFieldKey({ ...press, target }, platform), `${target.tagName} ${press.key}`).toBe(true);
          expect(isZoomChordInTextField({ ...press, target }, registry, platform), `${target.tagName} ${press.key}`).toBe(false);
          expect(registry.resolve({ ...press, target }), `${target.tagName} ${press.key}`).toBeUndefined();
        }
      }
    } finally {
      for (const element of [canvas, field, textBox]) element.remove();
    }
    // The one predicate: no Cmd/Ctrl, AltGr's Ctrl+Alt off macOS, and caret keys with any modifier.
    expect(keyTypesOrEditsText({ key: "=", ...mod(platform) }, platform)).toBe(false);
    expect(keyTypesOrEditsText({ key: "+", ...mod(platform) }, platform)).toBe(false);
    expect(keyTypesOrEditsText({ key: "Tab", ctrlKey: true }, platform)).toBe(false);
    expect(keyTypesOrEditsText({ key: "ArrowLeft", ...mod(platform) }, platform)).toBe(true);
    expect(keyTypesOrEditsText({ key: "Backspace", ...mod(platform) }, platform)).toBe(true);
    expect(keyTypesOrEditsText({ key: "q", ctrlKey: true, altKey: true }, platform)).toBe(platform !== "macos");
    for (const press of [{ key: "x" }, { key: "X" }, { key: "x", altKey: true }]) {
      expect(keyTypesOrEditsText(press, platform), JSON.stringify(press)).toBe(true);
    }
  });

  it("gives a zoom item a native accelerator only for a key that cannot type or edit text", () => {
    const native = nativeMenuShortcutOverrides(effectiveShortcutOverrides(TEXT_KEYS_ON_ZOOM, platform), platform);
    expect(native["view.zoomIn"]).toBeNull();
    expect(nativeMenuShortcutOverrides(BARE_ZOOM_KEYS, platform)).toEqual({
      "view.zoomIn": null, "view.zoomOut": null, [ACTUAL_SIZE_COMMAND_ID]: null
    });
    // The first safe key is the accelerator; the webview runs the others.
    const main = platform === "macos" ? "Cmd" : "Ctrl";
    expect(nativeMenuShortcutOverrides({ commands: { "view.zoomIn": ["X", "Cmd+ArrowUp", "Cmd+9"] } }, platform))
      .toEqual({ "view.zoomIn": `${main}+9` });
    // Other menu items are unchanged.
    expect(nativeMenuShortcutOverrides({ commands: { "view.toggleRulers": ["Cmd+0"] } }, platform))
      .toEqual({ "view.toggleRulers": `${main}+0` });
  });

  it("shows the keys in Preferences > Keyboard, where conflict checks see them", () => {
    const actions = keyboardShortcutActions(platform);
    const row = (id: string) => actions.find(action => action.id === id && action.scope === "commands");
    expect(row("view.zoomIn")).toMatchObject({ title: "Zoom In", defaults: ["Cmd+=", "Shift+Cmd+>"] });
    expect(row("view.zoomOut")).toMatchObject({ title: "Zoom Out", defaults: ["Cmd+-", "Shift+Cmd+<"] });
    expect(row(ACTUAL_SIZE_COMMAND_ID)).toMatchObject({ title: "Actual Size", defaults: ["Cmd+0"] });
    const rulers = row("view.toggleRulers")!;
    for (const [key, owner] of [["Cmd+0", ACTUAL_SIZE_COMMAND_ID], ["Cmd+=", "view.zoomIn"], ["Cmd++", "view.zoomIn"],
      ["Cmd+-", "view.zoomOut"], ["Shift+Cmd+>", "view.zoomIn"]] as const) {
      const result = editShortcut(actions, {}, rulers, { kind: "assign", key }, platform);
      expect(result.kind, key).toBe("conflict");
      expect(result.kind === "conflict" && result.actions.map(action => action.id), key).toEqual([owner]);
    }
    // A custom key relabels the native menu item. Off macOS Ctrl+Alt is AltGr, which types text, so
    // that key gets no accelerator there (the webview runs it outside text fields).
    expect(nativeMenuShortcutOverrides({ commands: { [ACTUAL_SIZE_COMMAND_ID]: ["Alt+Cmd+0"] } }, platform))
      .toEqual({ [ACTUAL_SIZE_COMMAND_ID]: platform === "macos" ? "Alt+Cmd+0" : null });
    expect(nativeMenuShortcutOverrides({ commands: { [ACTUAL_SIZE_COMMAND_ID]: ["Shift+Cmd+0"] } }, platform))
      .toEqual({ [ACTUAL_SIZE_COMMAND_ID]: platform === "macos" ? "Shift+Cmd+0" : "Ctrl+Shift+0" });
  });
});

/** Keys a user saved before 1.2.3 made Cmd/Ctrl+0, = and - the zoom defaults. */
const SAVED_ON_ZOOM_CHORDS: ShortcutOverrides = {
  commands: { "view.toggleRulers": ["Cmd+0"], "view.toggleCrosshairs": ["Cmd+="], "layout.sendBackward": ["Cmd+-"] }
};

describe.each(PLATFORMS)("saved keys on the new zoom chords (%s)", platform => {
  const effective = () => effectiveShortcutOverrides(SAVED_ON_ZOOM_CHORDS, platform);

  it("binds the user's saved keys and leaves the zoom defaults on those chords unbound", () => {
    const primary = mod(platform);
    // The defect: both commands claimed the chord, so neither ran.
    expect(registryFor(platform, SAVED_ON_ZOOM_CHORDS).resolve({ key: "0", code: "Digit0", ...primary })).toBeUndefined();

    const registry = registryFor(platform, effective());
    expect(registry.resolve({ key: "0", code: "Digit0", ...primary })).toBe("view.toggleRulers");
    expect(registry.resolve({ key: "=", code: "Equal", ...primary })).toBe("view.toggleCrosshairs");
    expect(registry.resolve({ key: "+", code: "Equal", shiftKey: true, ...primary })).toBe("view.toggleCrosshairs");
    expect(registry.resolve({ key: "-", code: "Minus", ...primary })).toBe("layout.sendBackward");
    // The zoom commands keep the defaults no saved key took.
    expect(registry.resolve({ key: ">", code: "Period", shiftKey: true, ...primary })).toBe("view.zoomIn");
    expect(registry.resolve({ key: "<", code: "Comma", shiftKey: true, ...primary })).toBe("view.zoomOut");
    expect(registry.conflicts()).toEqual([]);
    // Nothing yields without a saved key on its chord.
    const unrelated = { commands: { "view.toggleRulers": ["Alt+Cmd+9"] } };
    expect(effectiveShortcutOverrides(unrelated, platform)).toBe(unrelated);
  });

  it("shows the yielded zoom keys as unassigned in Preferences, its conflict check, and both menus", () => {
    const actions = keyboardShortcutActions(platform);
    const row = (id: string) => actions.find(action => action.id === id && action.scope === "commands")!;
    expect(actionShortcutKeys(row(ACTUAL_SIZE_COMMAND_ID), effective())).toEqual([]);
    expect(actionShortcutKeys(row("view.zoomIn"), effective())).toEqual(["Shift+Cmd+>"]);
    expect(actionShortcutKeys(row("view.zoomOut"), effective())).toEqual(["Shift+Cmd+<"]);
    expect(actionShortcutKeys(row("view.toggleRulers"), effective())).toEqual(["Cmd+0"]);
    // Cmd/Ctrl+0 is Show Rulers' alone: taking it for Actual Size, or resetting Actual Size, asks first.
    for (const edit of [{ kind: "assign", key: "Cmd+0" }, { kind: "reset" }] as const) {
      const result = editShortcut(actions, SAVED_ON_ZOOM_CHORDS, row(ACTUAL_SIZE_COMMAND_ID), edit, platform);
      expect(result.kind === "conflict" && result.actions.map(action => action.id), edit.kind).toEqual(["view.toggleRulers"]);
    }
    // The native menu drops the yielded accelerators instead of carrying the same key twice.
    const native = nativeMenuShortcutOverrides(effective(), platform);
    expect(native[ACTUAL_SIZE_COMMAND_ID]).toBeNull();
    expect(native["view.toggleRulers"]).toBe(platform === "macos" ? "Cmd+0" : "Ctrl+0");
    const view = buildAppMenuModel({
      rulersVisible: true, crosshairsVisible: true, canUndo: true, canRedo: true, hasSelection: true,
      hasSelectedMolecule: true, toolbars: [], platform, keybindingOverrides: effective()
    }).find(section => section.id === "view")!;
    const item = (id: string) => view.items.find(entry => entry.kind === "command" && entry.commandId === id);
    expect(item(ACTUAL_SIZE_COMMAND_ID)).not.toHaveProperty("accelerator", "Cmd+0");
    expect(item("view.toggleRulers")).toMatchObject({ accelerator: "Cmd+0" });
  });
});

describe.each(PLATFORMS)("keys saved for commands and the new zoom defaults (%s)", platform => {
  const actions = keyboardShortcutActions(platform);
  const row = (id: string) => actions.find(action => action.id === id && action.scope === "commands")!;
  const primary = mod(platform);

  it("marks exactly the three 1.2.3 zoom chords as yielding defaults", () => {
    expect(actions.filter(action => action.yieldingDefaults).map(action => [action.id, action.yieldingDefaults])).toEqual(expect.arrayContaining([
      ["view.zoomIn", ["Cmd+="]], ["view.zoomOut", ["Cmd+-"]], [ACTUAL_SIZE_COMMAND_ID, ["Cmd+0"]]
    ]));
    expect(actions.filter(action => action.yieldingDefaults)).toHaveLength(3);
  });

  it("gives Cmd/Ctrl+= , - and 0 to zoom on a fresh install", () => {
    expect(effectiveShortcutOverrides(undefined, platform)).toBeUndefined();
    const registry = registryFor(platform, effectiveShortcutOverrides({}, platform));
    expect(registry.resolve({ key: "=", code: "Equal", ...primary })).toBe("view.zoomIn");
    expect(registry.resolve({ key: "-", code: "Minus", ...primary })).toBe("view.zoomOut");
    expect(registry.resolve({ key: "0", code: "Digit0", ...primary })).toBe(ACTUAL_SIZE_COMMAND_ID);
    expect(nativeMenuShortcutOverrides(effectiveShortcutOverrides({}, platform), platform)).toEqual({});
  });

  it("counts no key saved for a command the catalog no longer has", () => {
    const retired: ShortcutOverrides = { commands: { "style.importStyleSheet": ["Cmd+0"] } };
    const effective = effectiveShortcutOverrides(retired, platform);
    expect(effective).toBe(retired);
    expect(actionShortcutKeys(row(ACTUAL_SIZE_COMMAND_ID), effective)).toEqual(["Cmd+0"]);
    expect(registryFor(platform, effective).resolve({ key: "0", code: "Digit0", ...primary })).toBe(ACTUAL_SIZE_COMMAND_ID);
    expect(nativeMenuShortcutOverrides(effective, platform)).not.toHaveProperty(ACTUAL_SIZE_COMMAND_ID);
  });

  it("saves only the key the user chose with Replace, never a given-way default as removed", () => {
    // Show Crosshairs holds Cmd/Ctrl+=, so Zoom In has only Shift+Cmd+>; Save takes that with Replace.
    const result = editShortcut(actions, SAVED_ON_ZOOM_CHORDS, row("document.save"), { kind: "assign", key: "Shift+Cmd+>" }, platform, true);
    if (result.kind !== "updated") throw new Error(result.kind);
    expect(result.overrides.commands).toEqual({ ...SAVED_ON_ZOOM_CHORDS.commands, "view.zoomIn": ["Cmd+="], "document.save": ["Shift+Cmd+>"] });
    expect(actionShortcutKeys(row("view.zoomIn"), effectiveShortcutOverrides(result.overrides, platform))).toEqual([]);
    // Once Show Crosshairs is reset, Cmd/Ctrl+= zooms in again.
    const reset = editShortcut(actions, result.overrides, row("view.toggleCrosshairs"), { kind: "reset" }, platform);
    if (reset.kind !== "updated") throw new Error(reset.kind);
    expect(registryFor(platform, effectiveShortcutOverrides(reset.overrides, platform)).resolve({ key: "=", code: "Equal", ...primary }))
      .toBe("view.zoomIn");
    // Replace taking Actual Size's chord for Show Rulers on a fresh install saves the user's key alone.
    const taken = editShortcut(actions, {}, row("view.toggleRulers"), { kind: "assign", key: "Cmd+0" }, platform, true);
    expect(taken).toEqual({ kind: "updated", overrides: { commands: { "view.toggleRulers": ["Cmd+0"] } } });
  });
});

describe("native View menu", () => {
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src-tauri/src/lib.rs"), "utf8");

  it("sends its zoom items off macOS to the event that respects text focus", () => {
    expect(source).toContain(`const DOM_ZOOM_MENU_COMMAND_EVENT: &str = "${ZOOM_MENU_TEXT_GUARDED_EVENT}";`);
    const respects = source.split("fn zoom_menu_command_respects_text_focus(command_id: &str) -> bool {")[1]!.split("\n}\n")[0]!;
    expect(respects).toContain('cfg!(not(target_os = "macos"))');
    for (const id of ["ZOOM_IN_COMMAND_ID", "ZOOM_OUT_COMMAND_ID", "ACTUAL_SIZE_COMMAND_ID"]) expect(respects).toContain(id);
    const emit = source.split("fn emit_menu_command<R: Runtime>(")[1]!.split("\nfn ")[0]!;
    const guarded = emit.indexOf("zoom_menu_command_respects_text_focus(command_id)");
    expect(guarded).toBeGreaterThan(-1);
    expect(emit.indexOf("DOM_ZOOM_MENU_COMMAND_EVENT", guarded)).toBeGreaterThan(guarded);
    // Ahead of the ordinary route to the document window.
    expect(guarded).toBeLessThan(emit.indexOf("return emit_command_to_main(app, command_id);"));
  });

  it("runs a guarded zoom item only while no text field has focus", () => {
    const run = vi.fn();
    const stop = installTextGuardedZoomMenuCommands(run);
    const send = (detail: unknown) => window.dispatchEvent(new CustomEvent(ZOOM_MENU_TEXT_GUARDED_EVENT, { detail }));
    const canvas = document.createElement("div"); canvas.tabIndex = 0;
    const field = Object.assign(document.createElement("input"), { type: "number" });
    const textBox = document.createElement("textarea"); textBox.className = "text-object-editor";
    const checkbox = Object.assign(document.createElement("input"), { type: "checkbox" });
    document.body.append(canvas, field, textBox, checkbox);
    try {
      for (const focused of [field, textBox]) {
        focused.focus();
        for (const id of ZOOM_MENU_COMMAND_IDS) send({ commandId: id });
        expect(run, focused.outerHTML).not.toHaveBeenCalled();
      }
      for (const focused of [canvas, checkbox]) {
        focused.focus();
        send({ commandId: "view.zoomIn" });
        expect(run).toHaveBeenCalledExactlyOnceWith("view.zoomIn");
        run.mockClear();
      }
      (document.activeElement as HTMLElement | null)?.blur();
      send({ commandId: ACTUAL_SIZE_COMMAND_ID });
      expect(run).toHaveBeenCalledExactlyOnceWith(ACTUAL_SIZE_COMMAND_ID);
      run.mockClear();
      // Only the zoom items come this way.
      for (const detail of [{ commandId: "view.toggleRulers" }, { commandId: 1 }, null, undefined]) send(detail);
      expect(run).not.toHaveBeenCalled();
      stop();
      send({ commandId: "view.zoomIn" });
      expect(run).not.toHaveBeenCalled();
    } finally {
      stop();
      for (const element of [canvas, field, textBox, checkbox]) element.remove();
    }
  });

  it("builds the three zoom items first in View, the same on every platform", () => {
    const viewMenu = source.split("fn create_view_menu<R: Runtime>")[1]!.split("fn create_toolbars_menu")[0]!;
    const items = viewMenu.split('"View",')[1]!;
    expect(items.indexOf("&zoom_in,")).toBeLessThan(items.indexOf("&zoom_out,"));
    expect(items.indexOf("&zoom_out,")).toBeLessThan(items.indexOf("&actual_size,"));
    expect(items.indexOf("&actual_size,")).toBeLessThan(items.indexOf("&zoom_separator,"));
    expect(items.indexOf("&zoom_separator,")).toBeLessThan(items.indexOf("&show_rulers,"));
    for (const [id, method] of [["ZOOM_IN_COMMAND_ID", "zoom_in"], ["ZOOM_OUT_COMMAND_ID", "zoom_out"], ["ACTUAL_SIZE_COMMAND_ID", "actual_size"]]) {
      expect(viewMenu).toContain(`zoom_menu_shortcut(app, ${id}, scheme.${method}())`);
    }
    // No platform branch: macOS shows it app-wide, Windows on the document window (install_app_menu).
    expect(viewMenu.split("let show_rulers")[0]).not.toContain("#[cfg");
    for (const [method, accelerator] of [["zoom_in", "CmdOrCtrl+="], ["zoom_out", "CmdOrCtrl+-"], ["actual_size", "CmdOrCtrl+0"]]) {
      expect(source).toMatch(new RegExp(`fn ${method}\\(self\\) -> &'static str \\{\\s*match self \\{\\s*Self::ChemDraw => "${accelerator.replace("+", "\\+")}",`));
    }
    expect(source).toContain('const ZOOM_IN_COMMAND_ID: &str = "view.zoomIn";');
    expect(source).toContain('const ZOOM_OUT_COMMAND_ID: &str = "view.zoomOut";');
    expect(source).toContain('const ACTUAL_SIZE_COMMAND_ID: &str = "view.zoomPercent.100";');
  });
});

describe.each(PLATFORMS)("zoom keys in the document window (%s)", platform => {
  let container: HTMLDivElement, root: Root;
  beforeEach(() => {
    vi.stubGlobal("localStorage", new MemoryStorage()); window.history.replaceState(null, "", "/?agentBridge=1");
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount()); container.remove(); delete window.__CHEMDRAFT_AGENT__;
    window.history.replaceState(null, "", "/"); vi.restoreAllMocks(); vi.unstubAllGlobals();
  });
  const scale = () => (window.__CHEMDRAFT_AGENT__!.snapshot().viewport as { scale: number }).scale;
  async function press(target: EventTarget, init: KeyboardEventInit) {
    const event = new KeyboardEvent("keydown", { ...init, ...mod(platform), bubbles: true, cancelable: true });
    await act(async () => { target.dispatchEvent(event); });
    return event;
  }

  it("zooms from the canvas and leaves a focused text field alone", async () => {
    await act(async () => root.render(createElement(MainWindow, { initialDocument: createPhase4Document("Zoom keys"),
      initialPaletteMode: "hidden", nativePalette: true, initialRulersVisible: false, initialCrosshairsVisible: false,
      shortcutPlatform: platform })));
    const canvas = container.querySelector<HTMLElement>('[aria-label="Document workspace"]')!;
    expect(scale()).toBe(1);
    expect((await press(canvas, { key: "=", code: "Equal" })).defaultPrevented).toBe(true);
    expect(scale()).toBe(1.25);
    await press(canvas, { key: "+", code: "Equal", shiftKey: true });
    expect(scale()).toBe(1.5);
    await press(canvas, { key: "-", code: "Minus" });
    expect(scale()).toBe(1.25);
    await press(canvas, { key: "0", code: "Digit0" });
    expect(scale()).toBe(1);

    const field = document.createElement("input"); field.type = "text";
    canvas.append(field); field.focus();
    for (const init of [{ key: "=", code: "Equal" }, { key: "-", code: "Minus" }, { key: "0", code: "Digit0" }]) {
      // Claimed (so the macOS menu's key equivalent cannot zoom either) but not acted on.
      expect((await press(field, init)).defaultPrevented, init.key).toBe(true);
      expect(scale(), init.key).toBe(1);
    }
    field.remove();
  });

  it("runs the native menu's guarded zoom items, except while a text field has focus", async () => {
    await act(async () => root.render(createElement(MainWindow, { initialDocument: createPhase4Document("Menu zoom"),
      initialPaletteMode: "hidden", nativePalette: true, initialRulersVisible: false, initialCrosshairsVisible: false,
      shortcutPlatform: platform })));
    const canvas = container.querySelector<HTMLElement>('[aria-label="Document workspace"]')!;
    const menu = async (commandId: string) => {
      await act(async () => { window.dispatchEvent(new CustomEvent(ZOOM_MENU_TEXT_GUARDED_EVENT, { detail: { commandId } })); });
    };
    await menu("view.zoomIn");
    expect(scale()).toBe(1.25);
    const field = document.createElement("input"); field.type = "text";
    canvas.append(field); field.focus();
    for (const id of ZOOM_MENU_COMMAND_IDS) await menu(id);
    expect(scale()).toBe(1.25);
    field.remove();
    await menu(ACTUAL_SIZE_COMMAND_ID);
    expect(scale()).toBe(1);
  });

  it("types a bare key the user gave zoom into a focused text field, and zooms with it elsewhere", async () => {
    saveKeybindingSettings({ scheme: "chemdraw", overrides: { chemdraw: BARE_ZOOM_KEYS } });
    await act(async () => root.render(createElement(MainWindow, { initialDocument: createPhase4Document("Bare zoom keys"),
      initialPaletteMode: "hidden", nativePalette: true, initialRulersVisible: false, initialCrosshairsVisible: false,
      shortcutPlatform: platform })));
    const canvas = container.querySelector<HTMLElement>('[aria-label="Document workspace"]')!;
    const bare = async (target: EventTarget) => {
      const event = new KeyboardEvent("keydown", { key: "=", code: "Equal", bubbles: true, cancelable: true });
      await act(async () => { target.dispatchEvent(event); });
      return event;
    };
    const field = document.createElement("input"); field.type = "text";
    canvas.append(field); field.focus();
    expect((await bare(field)).defaultPrevented).toBe(false);
    expect(scale()).toBe(1);
    field.remove();
    expect((await bare(canvas)).defaultPrevented).toBe(true);
    expect(scale()).toBe(1.25);
  });

  it("types X and moves the caret with Alt+Left in a text box when the user gave them to Zoom In", async () => {
    saveKeybindingSettings({ scheme: "chemdraw", overrides: { chemdraw: TEXT_KEYS_ON_ZOOM } });
    await act(async () => root.render(createElement(MainWindow, { initialDocument: createPhase4Document("Text keys on zoom"),
      initialPaletteMode: "hidden", nativePalette: true, initialRulersVisible: false, initialCrosshairsVisible: false,
      shortcutPlatform: platform })));
    const canvas = container.querySelector<HTMLElement>('[aria-label="Document workspace"]')!;
    const send = async (target: EventTarget, init: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
      await act(async () => { target.dispatchEvent(event); });
      return event;
    };
    const textBox = document.createElement("textarea"); textBox.className = "text-object-editor";
    const field = document.createElement("input"); field.type = "text";
    for (const target of [textBox, field]) {
      canvas.append(target); target.focus();
      for (const press of TEXT_KEY_PRESSES) {
        expect((await send(target, press)).defaultPrevented, `${target.tagName} ${press.key}`).toBe(false);
        expect(scale(), `${target.tagName} ${press.key}`).toBe(1);
      }
      target.remove();
    }
    expect((await send(canvas, TEXT_KEY_PRESSES[0])).defaultPrevented).toBe(true);
    expect(scale()).toBe(1.25);
    await send(canvas, TEXT_KEY_PRESSES[1]);
    expect(scale()).toBe(1.5);
  });

  it("runs the user's saved keys on the new zoom chords, and zooms with the classic chords", async () => {
    saveKeybindingSettings({ scheme: "chemdraw", overrides: { chemdraw: SAVED_ON_ZOOM_CHORDS } });
    await act(async () => root.render(createElement(MainWindow, { initialDocument: createPhase4Document("Saved keys"),
      initialPaletteMode: "hidden", nativePalette: true, initialRulersVisible: false, initialCrosshairsVisible: false,
      shortcutPlatform: platform })));
    const canvas = container.querySelector<HTMLElement>('[aria-label="Document workspace"]')!;
    expect(container.querySelector(".ruler-corner")).toBeNull();
    expect((await press(canvas, { key: "0", code: "Digit0" })).defaultPrevented).toBe(true);
    expect(container.querySelector(".ruler-corner")).not.toBeNull();
    await press(canvas, { key: "=", code: "Equal" });
    await press(canvas, { key: "-", code: "Minus" });
    expect(scale()).toBe(1);
    await press(canvas, { key: ">", code: "Period", shiftKey: true });
    expect(scale()).toBe(1.25);
  });
});
