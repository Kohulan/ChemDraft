import type { MoleculeBond, MoleculeObject } from "@chemdraft/chem-core";
import { nativeSingleBondGraphMetadata, stereoPerceptionMolfile } from "@chemdraft/document-workflow-core";
import { doubleBondStereoState } from "./interaction/doubleBondStereo";
import type { StereoEngine } from "./stereoReadout";

/**
 * Clean Up 2D stereo guard (1.2.4 stopgap; a stereo-aware layout is the 1.3 fix).
 *
 * The polygon-and-tree layout behind Clean Up 2D keeps wedges but lays rings out with a fixed
 * winding, so a molecule can come back as a different stereoisomer. This guard reads the stereo
 * of the molecule before and after that layout twice, and the caller keeps the molecule exactly
 * as drawn unless both readings agree that nothing changed:
 *
 * 1. The CIP descriptors from the app's OpenChemLib perceivers (the same ones the stereo readout
 *    uses, on the same `stereoPerceptionMolfile`). If any stereocenter or stereo double bond
 *    reads differently, or gains or loses a definition, the layout is refused.
 * 2. The drawing itself: which side of each such double bond its substituents are drawn on, and
 *    the handedness its wedges and hashes give each such center. Every SMILES or molfile writer,
 *    Copy As SMILES (RDKit) included, reads E/Z and R/S from exactly these coordinates and
 *    wedges. Where the drawing settles them (each substituent clearly off the double bond's
 *    line, the two at one end on opposite sides; a center's wedged neighbors spanning a real
 *    volume) every reader agrees with it. Where it does not, readers disagree: OpenChemLib once
 *    read Z both before and after a Clean Up while the SMILES the app exported went from E to Z.
 *    So the layout is refused when this reading changes, or when the drawing before or after
 *    does not settle it, and the status names the double bond or center.
 *
 * Comparison is by drawn identity, not by a SMILES string: centers are keyed by atom id and
 * double bonds by bond id. `stereoPerceptionMolfile` writes atoms in document order and the
 * perceivers report in that input order, so index i is `molecule.atoms[i]`. Atoms are named in
 * messages as the canvas's "Show atom numbers" numbers them: element and 1-based index.
 */

/** Why the guard kept a molecule as drawn. */
export type CleanUpStereoRefusal = "changed" | "unchecked";
/** Why Clean Up kept a molecule as drawn: its stereo, or a layout worse than the drawing. */
export type CleanUpRefusal = CleanUpStereoRefusal | "layout";

/** One molecule Clean Up kept as drawn. */
export interface CleanUpSkip {
  objectId: string;
  reason: CleanUpRefusal;
  /** The status sentence that names the structure and what tidying it would have done, when
   *  Clean Up has a more specific one than the reason's own. */
  message?: string;
}

export interface CleanUpStereoSignature {
  /** Every atom the engine calls a stereocenter, with its CIP descriptor or "unspecified". */
  centers: ReadonlyMap<string, "R" | "S" | "unspecified">;
  /** Every double bond with a defined geometry, with its CIP descriptor. */
  doubleBonds: ReadonlyMap<string, "E" | "Z" | "unspecified">;
}

/** CIP stereo of a drawn molecule, keyed by atom and bond id. Throws when it cannot be read. */
export function cleanUpStereoSignature(molecule: MoleculeObject, engine: StereoEngine): CleanUpStereoSignature {
  const molfile = stereoPerceptionMolfile(molecule);
  const centers = new Map<string, "R" | "S" | "unspecified">();
  const perceivedCenters = engine.perceiveStereoCentersFromMolfile(molfile);
  if (perceivedCenters.length !== molecule.atoms.length) {
    throw new Error("Stereo perception did not align with the drawn atoms.");
  }
  perceivedCenters.forEach((center, index) => {
    if (center.isStereoCenter) centers.set(molecule.atoms[index]!.id, center.descriptor);
  });
  const bondIdByPair = new Map<string, string>();
  const pairKey = (a: string, b: string) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);
  for (const bond of molecule.bonds) bondIdByPair.set(pairKey(bond.fromAtomId, bond.toAtomId), bond.id);
  const doubleBonds = new Map<string, "E" | "Z" | "unspecified">();
  for (const entry of engine.perceiveDoubleBondStereoFromMolfile(molfile)) {
    const from = molecule.atoms[entry.from]?.id;
    const to = molecule.atoms[entry.to]?.id;
    const bondId = from && to ? bondIdByPair.get(pairKey(from, to)) : undefined;
    if (!bondId) throw new Error("Stereo perception reported a double bond that is not drawn.");
    doubleBonds.set(bondId, entry.descriptor);
  }
  return { centers, doubleBonds };
}

function sameEntries<T>(left: ReadonlyMap<string, T>, right: ReadonlyMap<string, T>): boolean {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) if (right.get(key) !== value) return false;
  return true;
}

/** True when two signatures describe the same stereoisomer, center by center and bond by bond. */
export function sameCleanUpStereo(before: CleanUpStereoSignature, after: CleanUpStereoSignature): boolean {
  return sameEntries(before.centers, after.centers) && sameEntries(before.doubleBonds, after.doubleBonds);
}

/** Pairs of atom ids the layout puts on top of each other (the app's layout-quality check). */
export type CoincidentAtomPairs = (molecule: MoleculeObject) => readonly (readonly [string, string])[];

/** A guard refusal, with the sentence naming what would change when the drawing's own geometry
 *  (not the engine's descriptors) is what refused. */
export interface CleanUpStereoVerdict {
  reason: CleanUpStereoRefusal;
  message?: string;
}

/**
 * Decide whether a cleaned-up molecule may replace the drawn one. Returns undefined when both
 * readings (see the top of this file) say its stereo is unchanged; "changed" when the engine's
 * descriptors flipped or were gained or lost, or when the drawing's own geometry says a double
 * bond or center would change or cannot be trusted (with a message naming it); and "unchecked"
 * when the drawing's stereo could not be read at all (an engine failure). The caller keeps the
 * drawn molecule for any refusal. Pure apart from the injected engine.
 *
 * `coincidentAtoms`, when given, also refuses a layout that newly puts an atom of a stereocenter
 * or stereo double bond, or one of their neighbors, on top of another atom. The perceivers do not
 * agree on such a drawing (OpenChemLib may still read R where RDKit reads no stereo at all, and
 * Copy As SMILES then drops it), so it cannot be trusted to carry the stereo.
 */
export function cleanUpStereoVerdict(
  before: MoleculeObject, after: MoleculeObject, engine: StereoEngine, coincidentAtoms?: CoincidentAtomPairs
): CleanUpStereoVerdict | undefined {
  let reference: CleanUpStereoSignature;
  try {
    reference = cleanUpStereoSignature(before, engine);
  } catch {
    return { reason: "unchecked" };
  }
  try {
    if (!sameCleanUpStereo(reference, cleanUpStereoSignature(after, engine))) return { reason: "changed" };
  } catch {
    // The drawing read fine before the layout and not after: do not trust the layout.
    return { reason: "changed" };
  }
  const drawn = drawnStereoChange(before, after, reference);
  if (drawn) return { reason: "changed", message: `Clean Up left ${cleanUpStructureName(before)} unchanged: ${drawn}.` };
  if (!coincidentAtoms) return undefined;
  const stereoAtoms = new Set(reference.centers.keys());
  for (const bond of after.bonds) {
    if (reference.doubleBonds.has(bond.id)) stereoAtoms.add(bond.fromAtomId).add(bond.toAtomId);
  }
  const watched = new Set(stereoAtoms);
  for (const bond of after.bonds) {
    if (stereoAtoms.has(bond.fromAtomId)) watched.add(bond.toAtomId);
    if (stereoAtoms.has(bond.toAtomId)) watched.add(bond.fromAtomId);
  }
  const pairKey = ([a, b]: readonly [string, string]) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);
  const existing = new Set(coincidentAtoms(before).map(pairKey));
  return coincidentAtoms(after).some(pair => !existing.has(pairKey(pair)) && (watched.has(pair[0]) || watched.has(pair[1])))
    ? { reason: "changed" } : undefined;
}

/** `cleanUpStereoVerdict`'s reason alone. */
export function cleanUpStereoRefusal(
  before: MoleculeObject, after: MoleculeObject, engine: StereoEngine, coincidentAtoms?: CoincidentAtomPairs
): CleanUpStereoRefusal | undefined {
  return cleanUpStereoVerdict(before, after, engine, coincidentAtoms)?.reason;
}

/**
 * Below this, the drawing does not settle a stereo element: a double-bond substituent within
 * about three degrees of the bond's line (the sine of the angle between them), or a wedged
 * center whose neighbors, lifted out of the page by their wedges and hashes, span almost no
 * volume (in unit bond vectors).
 */
export const DRAWN_STEREO_MIN_SEPARATION = 0.05;

/**
 * What the drawing's own geometry says would go wrong with the stereo the engine reads in
 * `reference`, as the end of a status sentence; undefined when before and after both settle every
 * such double bond and center and agree on each.
 */
function drawnStereoChange(before: MoleculeObject, after: MoleculeObject, reference: CleanUpStereoSignature): string | undefined {
  const index = new Map(before.atoms.map((atom, i) => [atom.id, i]));
  const atomName = (id: string) => `${before.atoms[index.get(id)!]!.element}${index.get(id)! + 1}`;
  const statesBefore = doubleBondStereoState(before), statesAfter = doubleBondStereoState(after);
  for (const bondId of reference.doubleBonds.keys()) {
    const bond = before.bonds.find(candidate => candidate.id === bondId);
    const cleaned = after.bonds.find(candidate => candidate.id === bondId);
    if (!bond || !cleaned || bond.stereo === "either" || !index.has(bond.fromAtomId) || !index.has(bond.toAtomId)) continue;
    const [first, second] = [bond.fromAtomId, bond.toAtomId].sort((a, b) => index.get(a)! - index.get(b)!);
    const name = `${atomName(first!)}=${atomName(second!)} double bond`;
    const was = statesBefore.get(bondId), now = statesAfter.get(bondId);
    if ((was === 1 || was === -1) && (now === 1 || now === -1) && was !== now) return `it would reverse the E/Z geometry of its ${name}`;
    if (!doubleBondDrawnClearly(before, bond)) {
      return `the E/Z geometry of its ${name} is ambiguous as drawn (a substituent in line with the bond, or both at one end on the same side)`;
    }
    if (!doubleBondDrawnClearly(after, cleaned)) return `it would leave the E/Z geometry of its ${name} ambiguous`;
  }
  for (const [atomId, descriptor] of reference.centers) {
    if (descriptor === "unspecified" || !index.has(atomId)) continue;
    const was = drawnCenterHandedness(before, atomId), now = drawnCenterHandedness(after, atomId);
    // No wedge or hash starts at this center in one of the drawings: there is no drawn reading.
    if (was === undefined || now === undefined) continue;
    const name = `${atomName(atomId)} stereocenter`;
    if (was !== 0 && now !== 0 && was !== now) return `it would invert its ${name}`;
    if (was === 0) return `the wedges at its ${name} are ambiguous as drawn`;
    if (now === 0) return `it would leave the wedges at its ${name} ambiguous`;
  }
  return undefined;
}

/** The other atoms bonded to `atomId`, each once. */
function neighborIds(molecule: MoleculeObject, atomId: string, except?: string): string[] {
  return [...new Set(molecule.bonds.flatMap(bond =>
    bond.fromAtomId === atomId ? [bond.toAtomId] : bond.toAtomId === atomId ? [bond.fromAtomId] : []))]
    .filter(id => id !== except && id !== atomId);
}

/**
 * True when the drawing settles this double bond's E/Z for any reader: every substituent is
 * clearly off the bond's line, and where one end has two, they are on opposite sides.
 */
export function doubleBondDrawnClearly(molecule: MoleculeObject, bond: MoleculeBond): boolean {
  const atoms = new Map(molecule.atoms.map(atom => [atom.id, atom]));
  const a = atoms.get(bond.fromAtomId), b = atoms.get(bond.toAtomId);
  if (!a || !b) return false;
  const dx = b.x - a.x, dy = b.y - a.y, length = Math.hypot(dx, dy);
  if (!(length > 0)) return false;
  return [[a, b], [b, a]].every(([end, other]) => {
    const sides = neighborIds(molecule, end!.id, other!.id).map(id => {
      const ligand = atoms.get(id);
      if (!ligand) return 0;
      const lx = ligand.x - end!.x, ly = ligand.y - end!.y, reach = Math.hypot(lx, ly);
      return reach > 0 ? (dx * ly - dy * lx) / (length * reach) : 0;
    });
    if (sides.some(side => !(Math.abs(side) >= DRAWN_STEREO_MIN_SEPARATION))) return false;
    return sides.length !== 2 || Math.sign(sides[0]!) !== Math.sign(sides[1]!);
  });
}

/**
 * The handedness the drawing's wedges and hashes give a center: the sign of the volume its
 * neighbors span (unit bond vectors, lifted +1 out of the page by a wedge and -1 by a hash that
 * starts at the center, taken in atom order; with four neighbors, the volume of their
 * tetrahedron). 0 when the volume is too small to read; undefined when no wedge or hash starts
 * at the center, or it has fewer than three or more than four neighbors.
 */
export function drawnCenterHandedness(molecule: MoleculeObject, atomId: string): -1 | 0 | 1 | undefined {
  const index = new Map(molecule.atoms.map((atom, i) => [atom.id, i]));
  const center = molecule.atoms[index.get(atomId) ?? -1];
  if (!center) return undefined;
  const lift = new Map<string, number>();
  for (const bond of molecule.bonds) {
    if (bond.fromAtomId !== atomId) continue;
    if (bond.display?.bondStyle === "wedge") lift.set(bond.toAtomId, 1);
    else if (bond.display?.bondStyle === "hashed") lift.set(bond.toAtomId, -1);
  }
  const ligands = neighborIds(molecule, atomId).filter(id => index.has(id)).sort((a, b) => index.get(a)! - index.get(b)!);
  if (lift.size === 0 || ligands.length < 3 || ligands.length > 4) return undefined;
  const vectors = ligands.map(id => {
    const ligand = molecule.atoms[index.get(id)!]!;
    const dx = ligand.x - center.x, dy = ligand.y - center.y, reach = Math.hypot(dx, dy);
    return reach > 0 ? [dx / reach, dy / reach, lift.get(id) ?? 0] : [0, 0, lift.get(id) ?? 0];
  });
  const det = (p: number[], q: number[], r: number[]) =>
    p[0]! * (q[1]! * r[2]! - q[2]! * r[1]!) - p[1]! * (q[0]! * r[2]! - q[2]! * r[0]!) + p[2]! * (q[0]! * r[1]! - q[1]! * r[0]!);
  const minus = (p: number[], q: number[]) => p.map((value, i) => value - q[i]!);
  const volume = vectors.length === 3
    ? det(vectors[0]!, vectors[1]!, vectors[2]!)
    : det(minus(vectors[1]!, vectors[0]!), minus(vectors[2]!, vectors[0]!), minus(vectors[3]!, vectors[0]!));
  return Math.abs(volume) < DRAWN_STEREO_MIN_SEPARATION ? 0 : volume > 0 ? 1 : -1;
}

/** How a status sentence names one structure: its molecular formula. */
export function cleanUpStructureName(molecule: MoleculeObject): string {
  try {
    const formula = nativeSingleBondGraphMetadata(molecule.atoms, molecule.bonds).formula;
    if (formula) return formula;
  } catch {
    // A structure the formula writer cannot read still gets named, generically.
  }
  return "a structure";
}

/** Plain-words status for molecules Clean Up kept as drawn; undefined when none were. */
export function cleanUpStereoSkipStatus(
  skipped: readonly { reason: CleanUpRefusal; message?: string }[]
): string | undefined {
  if (skipped.length === 0) return undefined;
  const plain = skipped.filter(entry => !entry.message);
  const changed = plain.filter(entry => entry.reason === "changed").length;
  const unchecked = plain.filter(entry => entry.reason === "unchecked").length;
  const layout = plain.filter(entry => entry.reason === "layout").length;
  const count = (n: number) => `${n} ${n === 1 ? "structure" : "structures"}`;
  const parts: string[] = [];
  if (changed > 0) {
    parts.push(`Clean Up skipped ${count(changed)}: tidying ${changed === 1 ? "it" : "them"} would have changed ${changed === 1 ? "its" : "their"} stereochemistry.`);
  }
  if (unchecked > 0) {
    parts.push(`Clean Up skipped ${count(unchecked)}: ${unchecked === 1 ? "its" : "their"} stereochemistry couldn't be checked.`);
  }
  if (layout > 0) {
    parts.push(`Clean Up skipped ${count(layout)}: tidying ${layout === 1 ? "it" : "them"} would have made ${layout === 1 ? "its" : "their"} layout worse than the drawing.`);
  }
  parts.push(...skipped.flatMap(entry => entry.message ? [entry.message] : []));
  return parts.join(" ");
}
