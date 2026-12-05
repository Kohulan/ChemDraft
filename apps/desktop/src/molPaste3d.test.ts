import { beforeAll, describe, expect, it, vi } from "vitest";
import { inspectClipboardPayload, parseMolfileGraph } from "@chemdraft/clipboard-adapter";
import { serializeDocument } from "@chemdraft/chem-core";
import { chemicalIdentitySource, molfileHasDepth } from "@chemdraft/document-workflow-core";
import * as rdkitAdapter from "@chemdraft/rdkit-adapter";
import { compositionFromRdkitJson, ensureRdkit, type RdkitMinimalModule } from "@chemdraft/rdkit-adapter";
import {
  applyClipboardPastePayload, copyAsMolfileForExport, createPhase4Document, getSelectedMolecule, normalizeCommittedDocument,
  openNativeDocument
} from "./documentWorkflow";
import { loadRdkitWithAppLoader } from "./plugins/rdkitAppLoader";
import { installDomRdkitLoader } from "./testSupport/rdkitIdentity";

vi.mock("./rdkitWasmLoader", () => ({ registerRdkitWasmLoader: vi.fn() }));
vi.mock("./plugins/rdkitAppLoader", async importOriginal => {
  const original = await importOriginal<typeof import("./plugins/rdkitAppLoader")>();
  return { loadRdkitWithAppLoader: vi.fn(original.loadRdkitWithAppLoader) };
});

type AtomRow = [x: number, y: number, z: number, element: string];
type BondRow = [from: number, to: number, order: number, stereo: number];
const depthAtoms: AtomRow[] = [
  [0, 0, 0, "C"], [1, 0, 0, "F"], [-0.5, 0.866, 0, "Cl"], [-0.5, -0.866, 0, "Br"], [0.3, 0.25, 1, "I"]
];
const depthBonds: BondRow[] = [[1, 2, 1, 0], [1, 3, 1, 0], [1, 4, 1, 0], [1, 5, 1, 0]];
const coordinate = (value: number) => value.toFixed(4).padStart(10);
const column = (value: number) => String(value).padStart(3);
const atomLine = ([x, y, z, element]: AtomRow) =>
  `${coordinate(x)}${coordinate(y)}${coordinate(z)} ${element.padEnd(3)} 0  0  0  0  0  0  0  0  0  0  0  0`;
const bondLine = (bond: BondRow) => `${bond.map(column).join("")}  0  0  0`;
function v2000(name: string, atoms: AtomRow[], bonds: BondRow[], properties: string[] = []): string {
  return [
    name, `  ChemDraft         ${name === "Depth" ? "2D" : "3D"}`, "",
    `${column(atoms.length)}${column(bonds.length)}  0  0  0  0  0  0  0  0999 V2000`,
    ...atoms.map(atomLine), ...bonds.map(bondLine), ...properties, "M  END", ""
  ].join("\n");
}
const depth = v2000("Depth", depthAtoms, depthBonds);
const mirror = v2000("Mirror", [...depthAtoms.slice(0, 4), [0.3, 0.25, -1, "I"]], depthBonds);
const deuterated = v2000("Explicit deuterium", depthAtoms.map(([x, y, z, element]) =>
  [x, y, z, element === "F" ? "D" : element]), depthBonds);
const carbonChain = v2000("No stereocenters", [[0, 0, 0, "C"], [1.5, 0, 0, "C"], [2.2, 1.28, 0, "C"], [3.2, 1.5, 1.1, "C"]],
  [[1, 2, 1, 0], [2, 3, 1, 0], [3, 4, 1, 0]]);
const agree = v2000("Agree", depthAtoms, [...depthBonds.slice(0, 3), [1, 5, 1, 1]]);
const disagree = v2000("Disagree", depthAtoms, [...depthBonds.slice(0, 3), [1, 5, 1, 6]]);
const alkene = v2000("E alkene", [[-1.45, 0, 1.1, "F"], [-0.75, 0, 0, "C"], [0.75, 0, 0, "C"], [1.45, 0, -1.1, "F"]],
  [[1, 2, 1, 0], [2, 3, 2, 0], [3, 4, 1, 0]]);
const fragments = v2000("Two fragments", [...depthAtoms, [4, 0, 0, "C"], [5.5, 0, 0, "N"]],
  [...depthBonds, [6, 7, 1, 0]], ["M  CHG  1   7   1"]);
const secondConflict = v2000("Second conflict", [...depthAtoms, ...depthAtoms],
  [...depthBonds, [6, 7, 1, 0], [6, 8, 1, 0], [6, 9, 1, 0], [6, 10, 1, 6]]);
const v3000 = [
  "V3000", "  ChemDraft         3D", "", "  0  0  0     0  0            999 V3000",
  "M  V30 BEGIN CTAB", "M  V30 COUNTS 5 4 0 0 0", "M  V30 BEGIN ATOM",
  ...depthAtoms.map(([x, y, z, element], i) => `M  V30 ${i + 1} ${element} ${x} ${y} ${z} 0`),
  "M  V30 END ATOM", "M  V30 BEGIN BOND",
  ...depthBonds.map(([from, to, order], i) => `M  V30 ${i + 1} ${order} ${from} ${to}`),
  "M  V30 END BOND", "M  V30 END CTAB", "M  END", ""
].join("\n");
const source3d = (block: string) => block.replace(/^.*\n.*\n/, "ChemDraft MOL paste\n  ChemDraft         3D\n");
const point = { x: 300, y: 250 };
const depthSmiles = "F[C@@](Cl)(Br)I";
const mirrorSmiles = "F[C@](Cl)(Br)I";
const waiting = "3D MOL paste is waiting for the chemistry engine to load. Paste again in a moment.";
const loadFailed = "3D MOL paste refused: the chemistry engine could not load. Paste again to retry.";
const mismatch = "3D MOL paste refused: the drawing does not match the source chemistry or stereochemistry.";

let rdkit: RdkitMinimalModule;
beforeAll(() => installDomRdkitLoader());

function paste(text: string, document = createPhase4Document()) {
  const payload = inspectClipboardPayload({ types: ["text/plain"], textItems: [{ type: "text/plain", text }] });
  expect(payload.kind).toBe("molfile");
  return applyClipboardPastePayload(document, payload, point);
}

function identity(text: string) {
  const mol = rdkit.get_mol(text, JSON.stringify({ removeHs: false }));
  if (!mol) throw new Error("RDKit could not read the fixture.");
  try {
    const { formula, formalCharge, atomCount, bondCount } = compositionFromRdkitJson(JSON.parse(mol.get_json!()));
    return { smiles: mol.get_smiles!(), formula, formalCharge, atomCount, bondCount };
  } finally { mol.delete(); }
}

function refuse(text: string, status: string, document = createPhase4Document()) {
  const result = paste(text, document);
  expect(result.status).toBe(status);
  expect(result.warnings).toContainEqual(expect.objectContaining({ message: status }));
  // MainWindow records an undo entry only for a changed document.
  expect(result.document).toBe(document);
  expect(result.document.selection).toBe(document.selection);
  expect(result.selectedObjectId).toBeUndefined();
}

it("pastes equal and one-unit z spreads through the planar path with the engine cold", () => {
  const planar = (lastZ: number) => v2000("Agree",
    depthAtoms.map(([x, y, , element], index) => [x, y, index === 4 ? lastZ : 2, element]),
    [...depthBonds.slice(0, 3), [1, 5, 1, 1]]);
  for (const lastZ of [2, 2.0001]) {
    const text = planar(lastZ);
    expect(molfileHasDepth(parseMolfileGraph(text, { includeZ: true }).atoms)).toBe(false);
    const result = paste(text);
    expect(result.status).toBe("Pasted editable MOL V2000 structure");
    const molecule = getSelectedMolecule(result.document)!;
    expect(molecule.structure).toBe(text);
    expect(molecule.bonds[3]?.display?.bondStyle).toBe("wedge");
  }
  expect(molfileHasDepth(parseMolfileGraph(planar(2.0002), { includeZ: true }).atoms)).toBe(true);
  expect(loadRdkitWithAppLoader).not.toHaveBeenCalled();
});

it("leaves the document alone during startup and retries a failed load on the next paste", async () => {
  const document = paste(agree.replace(coordinate(1) + " I", coordinate(0) + " I")).document;
  expect(document.selection.objectIds).toHaveLength(1);
  let rejectLoad!: (error: Error) => void;
  const stalled = new Promise<never>((_resolve, reject) => { rejectLoad = reject; });
  const load = vi.mocked(loadRdkitWithAppLoader);
  load.mockImplementationOnce(() => stalled);
  refuse(depth, waiting, document);
  refuse(depth, waiting, document);
  expect(load).toHaveBeenCalledTimes(1);
  rejectLoad(new Error("WASM unavailable"));
  await stalled.catch(() => {});
  // Let the app finish its failure handler before the next paste starts the retry.
  await new Promise(resolve => setTimeout(resolve, 0));
  load.mockResolvedValueOnce(rdkitAdapter);
  refuse(depth, loadFailed, document);
  expect(load).toHaveBeenCalledTimes(2);
  await vi.waitFor(() => expect(paste(depth, document).status).toBe("Pasted editable MOL V2000 structure"));
  expect(document.selection.objectIds).toHaveLength(1);
  expect(load).toHaveBeenCalledTimes(2);
});

interface AcceptedFixture {
  name: string;
  block: string;
  reference: string;
  smiles: string;
  wedge?: boolean;
  formula?: string;
  charge?: number;
  atoms?: number;
  bonds?: number;
  version?: "v2000" | "v3000";
}

const accepted: AcceptedFixture[] = [
  { name: "Depth", block: depth, reference: depth, smiles: depthSmiles, wedge: true },
  { name: "Mirror", block: mirror, reference: mirror, smiles: mirrorSmiles, wedge: true },
  { name: "explicit deuterium", block: deuterated, reference: deuterated, smiles: "[2H][C@@](Cl)(Br)I", formula: "CDBrClI", wedge: true },
  { name: "Agree", block: agree, reference: agree, smiles: depthSmiles, wedge: true },
  { name: "No stereocenters", block: carbonChain, reference: carbonChain, smiles: "CCCC", formula: "C4H10", atoms: 4, bonds: 3 },
  { name: "E alkene", block: alkene, reference: alkene, smiles: "F/C=C/F", formula: "C2H2F2", atoms: 4, bonds: 3 },
  { name: "V3000 LF", block: v3000, reference: v3000, smiles: depthSmiles, wedge: true, version: "v3000" },
  { name: "V3000 CRLF", block: v3000.replaceAll("\n", "\r\n"), reference: v3000, smiles: depthSmiles, wedge: true, version: "v3000" },
  { name: "headerless Depth", block: depth.split("\n").slice(3).join("\n"), reference: depth, smiles: depthSmiles, wedge: true },
  { name: "leading-blank Depth", block: "\n" + depth, reference: depth, smiles: depthSmiles, wedge: true },
  { name: "Two fragments", block: fragments, reference: fragments, smiles: depthSmiles + ".C[NH3+]",
    formula: "C2H6BrClFIN", charge: 1, atoms: 7, bonds: 5, wedge: true }
];

describe("with RDKit available", () => {
  beforeAll(async () => {
    rdkit = await ensureRdkit();
    await vi.waitFor(() => expect(paste(depth).status).toBe("Pasted editable MOL V2000 structure"));
  });

  it.each(accepted)("preserves $name as an editable, verified 2D molecule", ({
    block, reference, smiles, wedge = false, formula = "CBrClFI", charge = 0, atoms = 5, bonds = 4, version = "v2000"
  }) => {
    const expected = { smiles: identity(smiles).smiles, formula, formalCharge: charge, atomCount: atoms, bondCount: bonds };
    expect(identity(source3d(reference))).toEqual(expected);
    const result = paste(block);
    expect(result.status).toBe(`Pasted editable MOL ${version.toUpperCase()} structure`);
    const molecule = getSelectedMolecule(normalizeCommittedDocument(result.document));
    expect(molecule).toBeDefined();
    const wedges = molecule!.bonds.filter(bond => ["wedge", "hashed"].includes(bond.display?.bondStyle ?? ""));
    if (wedge) expect(wedges.some(bond => bond.fromAtomId === "atom_001")).toBe(true);
    else expect(wedges).toEqual([]);
    expect(molecule!.structureFormat).toBe(`molfile-${version}`);
    const warnings: string[] = [];
    expect(identity(chemicalIdentitySource(molecule!, warnings, version).molfile)).toEqual(expected);
    expect(warnings).toEqual([]);
    expect(identity(molecule!.structure)).toEqual(expected);
    const stored = parseMolfileGraph(molecule!.structure, { includeZ: true });
    expect(stored.atoms.every(atom => atom.z === 0)).toBe(true);
    if (smiles === "CCCC") expect(stored.bonds.every(bond => !bond.bondStyle && !bond.stereo)).toBe(true);
  });

  it.each([[depth, depthSmiles], [mirror, mirrorSmiles]])("keeps a mirror's identity through save, reopen and Copy As MOL",
    async (block, smiles) => {
      const document = normalizeCommittedDocument(paste(block).document);
      const reopened = openNativeDocument(serializeDocument(document)).document;
      expect(reopened).toBeDefined();
      const copied = await copyAsMolfileForExport(reopened!, "v2000");
      expect(copied).toBeDefined();
      expect(identity(copied!)).toEqual(identity(smiles));
    });

  const relative = v3000.replace("M  V30 4 1 1 5", "M  V30 4 1 1 5 CFG=1")
    .replace("M  V30 END CTAB", "M  V30 BEGIN COLLECTION\nM  V30 MDLV30/STEREL1 ATOMS=(1 1)\nM  V30 END COLLECTION\nM  V30 END CTAB");
  const sru = carbonChain.replace("M  END", ["M  STY  1   1 SRU", "M  SAL   1  2   2   3",
    "M  SBL   1  2   1   3", "M  SMT   1 n", "M  SCN  1   1 EU", "M  END"].join("\n"));

  it.each([
    ["Disagree", disagree, "the wedge and depth disagree at atom 1."],
    ["Second conflict", secondConflict, "the wedge and depth disagree at atom 6."],
    ["Relative", relative, "the source contains enhanced or relative stereochemistry."],
    ["SRU", sru, "the source contains a substance group that changes the graph."],
    ["Query", v3000.replace("2 F ", "2 [C,N] "), "the source contains query atoms, query bonds or atom lists."],
    ["Quoted query", v3000.replace("2 F ", '2 "NOT [C,N]" '), "the source contains query atoms, query bonds or atom lists."],
    ["Mapped", v3000.replace("1 C 0 0 0 0", "1 C 0 0 0 7"), "the source contains atom map numbers."],
    ["missing V3000 counts line", v3000.split("\n").filter(line => !line.endsWith("999 V3000")).join("\n"),
      "the block's header could not be read."],
    ["count mismatch", v3000.replace("COUNTS 5 4", "COUNTS 5 5"), "the source contains a record the MOL reader skipped."],
    ["V2000 count mismatch", depth.replace("\n  5  4 ", "\n  6  4 "), "the source contains a record the MOL reader skipped."],
    ["unknown property", depth.replace("M  END", "M  UNS  1\nM  END"), "the source contains a record the MOL reader skipped."],
    ["indeterminate order", v3000.replace("M  V30 4 1 1 5", "M  V30 4 0 1 5"), "the source has an indeterminate bond order."],
    ["duplicate endpoint pair", v3000.replace("M  V30 4 1 1 5", "M  V30 4 1 2 1"),
      "the drawing does not match the source chemistry or stereochemistry."]
  ])("refuses %s and keeps the current selection", (_name, block, status) => {
    const document = paste(depth).document;
    expect(document.selection.objectIds).toHaveLength(1);
    refuse(block, `3D MOL paste refused: ${status}`, document);
  });

  it("refuses a final read-back with the opposite handedness", () => {
    const document = paste(depth).document;
    const original = rdkit.get_mol.bind(rdkit);
    const read = vi.spyOn(rdkit, "get_mol").mockImplementation((text, options) =>
      original(text.startsWith("\n  ChemDraft\n") ? mirrorSmiles : text, options));
    try {
      refuse(depth, mismatch, document);
      expect(read.mock.calls.some(([text]) => text.startsWith("\n  ChemDraft\n"))).toBe(true);
    } finally { read.mockRestore(); }
  });
});

it("reads quoted V3000 and loose V2000 depth only when requested", () => {
  const quoted = v3000.replace("5 I ", '5 "I" ');
  expect(parseMolfileGraph(quoted, { includeZ: true }).atoms[4]?.z).toBe(1);
  const singleAtom = v2000("Loose", [[1, 2, 3, "C"]], []).replace(atomLine([1, 2, 3, "C"]), "1 2 3 C");
  expect(parseMolfileGraph(singleAtom, { includeZ: true }).atoms[0]?.z).toBe(3);
  expect(parseMolfileGraph(singleAtom)).toEqual({
    format: "molfile-v2000", atoms: [{ id: "atom_001", element: "C", x: 1, y: 2, formalCharge: 0 }], bonds: [], warnings: []
  });
  expect(parseMolfileGraph(quoted)).toEqual(parseMolfileGraph(v3000));
  expect(parseMolfileGraph(quoted).atoms.every(atom => !Object.hasOwn(atom, "z"))).toBe(true);
});

it.each([
  ["missing", "1 2"],
  ["blank", coordinate(1) + coordinate(2) + "          " + atomLine([1, 2, 3, "C"]).slice(30)],
  ["nonfinite", coordinate(1) + coordinate(2) + "  Infinity" + atomLine([1, 2, 3, "C"]).slice(30)]
])("rejects %s V2000 depth at the source atom number", (reason, row) => {
  const text = v2000("Invalid depth", [[1, 2, 3, "C"]], []).replace(atomLine([1, 2, 3, "C"]), row);
  expect(() => parseMolfileGraph(text, { includeZ: true })).toThrow(`3D MOL paste refused: atom 1 has ${reason} depth.`);
});
