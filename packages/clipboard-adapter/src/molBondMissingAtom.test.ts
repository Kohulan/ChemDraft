import { describe, expect, it } from "vitest";
import { parseMolfileGraph } from "./index";

// 1.2.4 C-00 Part C row C5: a MOL bond that names an atom the file does not have was accepted,
// then dropped on insert, silently changing the structure (ethanol pasted as CC.O). The reader
// must refuse the whole molfile and say which bond, which atom, and how many atoms there are.

function v2000(bondLines: string[], atomCount = 3, eol = "\n"): string {
  const atoms = [
    "    0.0000    0.0000    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0",
    "    1.2990    0.7500    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0",
    "    2.5981    0.0000    0.0000 O   0  0  0  0  0  0  0  0  0  0  0  0"
  ].slice(0, atomCount);
  const counts = `${String(atoms.length).padStart(3)}${String(bondLines.length).padStart(3)}  0  0  0  0  0  0  0  0999 V2000`;
  return ["ethanol", "  ChemDraft", "", counts, ...atoms, ...bondLines, "M  END", ""].join(eol);
}

function v3000(bondLines: string[]): string {
  return [
    "ethanol",
    "  ChemDraft",
    "",
    "  0  0  0     0  0            999 V3000",
    "M  V30 BEGIN CTAB",
    `M  V30 COUNTS 3 ${bondLines.length} 0 0 0`,
    "M  V30 BEGIN ATOM",
    "M  V30 1 C 0 0 0 0",
    "M  V30 2 C 1.299 0.75 0 0",
    "M  V30 3 O 2.5981 0 0 0",
    "M  V30 END ATOM",
    "M  V30 BEGIN BOND",
    ...bondLines.map((line) => `M  V30 ${line}`),
    "M  V30 END BOND",
    "M  V30 END CTAB",
    "M  END",
    ""
  ].join("\n");
}

describe("MOL bond naming a missing atom (C-00 C5)", () => {
  it("reads valid V2000 ethanol unchanged", () => {
    const graph = parseMolfileGraph(v2000(["  1  2  1  0", "  2  3  1  0"]));
    expect(graph.atoms.map((atom) => atom.element)).toEqual(["C", "C", "O"]);
    expect(graph.bonds.map((bond) => [bond.fromAtomId, bond.toAtomId, bond.order])).toEqual([
      ["atom_001", "atom_002", "single"], ["atom_002", "atom_003", "single"]
    ]);
  });

  it("reads valid V2000 ethanol with CRLF line ends identically to LF", () => {
    const lf = parseMolfileGraph(v2000(["  1  2  1  0", "  2  3  1  0"]));
    const crlf = parseMolfileGraph(v2000(["  1  2  1  0", "  2  3  1  0"], 3, "\r\n"));
    expect(crlf).toEqual(lf);
  });

  it("reads valid V3000 ethanol unchanged", () => {
    const graph = parseMolfileGraph(v3000(["1 1 1 2", "2 1 2 3"]));
    expect(graph.atoms.map((atom) => atom.element)).toEqual(["C", "C", "O"]);
    expect(graph.bonds.map((bond) => [bond.fromAtomId, bond.toAtomId, bond.order])).toEqual([
      ["atom_001", "atom_002", "single"], ["atom_002", "atom_003", "single"]
    ]);
  });

  it("refuses a V2000 bond naming an atom index past the atom count", () => {
    expect(() => parseMolfileGraph(v2000(["  1  2  1  0", "  2  9  1  0"])))
      .toThrow("V2000 bond 2 refers to atom 9, but the molfile has 3 atoms.");
  });

  it("refuses the same V2000 molfile with CRLF line ends", () => {
    expect(() => parseMolfileGraph(v2000(["  1  2  1  0", "  2  9  1  0"], 3, "\r\n")))
      .toThrow("V2000 bond 2 refers to atom 9, but the molfile has 3 atoms.");
  });

  it("refuses a V2000 bond whose first atom is out of range", () => {
    expect(() => parseMolfileGraph(v2000(["  4  2  1  0", "  2  3  1  0"])))
      .toThrow("V2000 bond 1 refers to atom 4, but the molfile has 3 atoms.");
  });

  it("refuses a V2000 bond naming atom 0", () => {
    expect(() => parseMolfileGraph(v2000(["  1  2  1  0", "  0  3  1  0"])))
      .toThrow("V2000 bond 2 refers to atom 0, but atom numbers start at 1.");
  });

  it("refuses a V2000 bond naming a negative atom index", () => {
    expect(() => parseMolfileGraph(v2000(["  1  2  1  0", "  2 -1  1  0"])))
      .toThrow("V2000 bond 2 refers to atom -1, but atom numbers start at 1.");
  });

  it("refuses a V2000 bond joining an atom to itself", () => {
    expect(() => parseMolfileGraph(v2000(["  1  2  1  0", "  2  2  1  0"])))
      .toThrow("V2000 bond 2 joins atom 2 to itself.");
  });

  it("refuses a V3000 bond naming an atom the molfile does not have", () => {
    expect(() => parseMolfileGraph(v3000(["1 1 1 2", "2 1 2 9"])))
      .toThrow("V3000 bond 2 refers to atom 9, but the molfile has no atom 9 (it has 3 atoms).");
  });

  it("refuses a V3000 bond naming atom 0", () => {
    expect(() => parseMolfileGraph(v3000(["1 1 1 2", "2 1 0 3"])))
      .toThrow("V3000 bond 2 refers to atom 0, but atom numbers start at 1.");
  });

  it("refuses a V3000 bond joining an atom to itself", () => {
    expect(() => parseMolfileGraph(v3000(["1 1 1 2", "2 1 3 3"])))
      .toThrow("V3000 bond 2 joins atom 3 to itself.");
  });
});
