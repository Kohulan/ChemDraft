import { describe, expect, it } from "vitest";
import type { MoleculeObject } from "@chemdraft/chem-core";
import { inspectClipboardPayload, type ParsedMolfileGraph } from "@chemdraft/clipboard-adapter";
import { applyClipboardPastePayload, createNativeMolfileMolecule, createPhase4Document } from "./documentWorkflow";

// 1.2.4 C-00 Part C row C5: pasting a V2000 MOL whose bond names a missing atom was reported as a
// clean paste while the bond was dropped (ethanol became CC.O). The paste must be refused whole.

function ethanol(secondBond: string, eol = "\n"): string {
  return [
    "ethanol", "  ChemDraft", "",
    "  3  2  0  0  0  0  0  0  0  0999 V2000",
    "    0.0000    0.0000    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0",
    "    1.2990    0.7500    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0",
    "    2.5981    0.0000    0.0000 O   0  0  0  0  0  0  0  0  0  0  0  0",
    "  1  2  1  0",
    secondBond,
    "M  END", ""
  ].join(eol);
}

function paste(text: string) {
  const document = createPhase4Document("MOL bond missing atom");
  const payload = inspectClipboardPayload({
    types: ["chemical/x-mdl-molfile"],
    textItems: [{ type: "chemical/x-mdl-molfile", text }]
  });
  expect(payload.kind).toBe("molfile");
  return { document, result: applyClipboardPastePayload(document, payload, { x: 260, y: 260 }) };
}

function molecules(result: { document: ReturnType<typeof createPhase4Document> }): MoleculeObject[] {
  return result.document.pages[0]!.objects.filter((object): object is MoleculeObject => object.type === "molecule");
}

describe("MOL paste with a bond naming a missing atom (C-00 C5)", () => {
  it("refuses the paste whole with the specific reader message", () => {
    const { document, result } = paste(ethanol("  2  9  1  0"));
    // Same document reference: nothing inserted, and MainWindow records no Undo step.
    expect(result.document).toBe(document);
    expect(molecules(result)).toHaveLength(0);
    expect(result.selectedObjectId).toBeUndefined();
    expect(result.status).toContain("V2000 bond 2 refers to atom 9, but the molfile has 3 atoms.");
    expect(result.status).not.toContain("Pasted editable");
    expect(result.warnings.map((warning) => warning.code)).toContain("clipboard.molfile_parse_failed");
  });

  it("refuses the CRLF variant the same way", () => {
    const { document, result } = paste(ethanol("  2  9  1  0", "\r\n"));
    expect(result.document).toBe(document);
    expect(result.status).toContain("V2000 bond 2 refers to atom 9, but the molfile has 3 atoms.");
  });

  it("still pastes valid ethanol with both bonds (LF and CRLF identical)", () => {
    const lf = paste(ethanol("  2  3  1  0")).result;
    const crlf = paste(ethanol("  2  3  1  0", "\r\n")).result;
    expect(lf.status).toBe("Pasted editable MOL V2000 structure");
    expect(crlf.status).toBe(lf.status);
    const [molecule] = molecules(lf);
    expect(molecule!.atoms.map((atom) => atom.element)).toEqual(["C", "C", "O"]);
    const element = new Map(molecule!.atoms.map((atom) => [atom.id, atom.element]));
    expect(molecule!.bonds.map((bond) => [element.get(bond.fromAtomId), element.get(bond.toAtomId), bond.order])).toEqual([
      ["C", "C", "single"], ["C", "O", "single"]
    ]);
    expect(molecules(crlf)).toEqual(molecules(lf));
  });

  it("does not silently drop a bond that reaches insertion with a missing atom", () => {
    // A graph built outside the reader (or by a future reader gap) must fail, not lose the bond.
    const graph: ParsedMolfileGraph = {
      format: "molfile-v2000",
      atoms: [
        { id: "atom_001", element: "C", x: 0, y: 0, formalCharge: 0 },
        { id: "atom_002", element: "C", x: 1.299, y: 0.75, formalCharge: 0 },
        { id: "atom_003", element: "O", x: 2.5981, y: 0, formalCharge: 0 }
      ],
      bonds: [
        { id: "bond_001", fromAtomId: "atom_001", toAtomId: "atom_002", order: "single" },
        { id: "bond_002", fromAtomId: "atom_002", toAtomId: "atom_009", order: "single" }
      ],
      warnings: []
    };
    expect(() => createNativeMolfileMolecule(
      createPhase4Document("Graph"), { x: 260, y: 260 }, ethanol("  2  3  1  0"), "molfile-v2000", graph
    )).toThrow("MOL bond bond_002 refers to atom atom_009, which the structure does not contain.");
  });
});
