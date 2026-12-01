import { moleculeToMolfileV2000, type MoleculeObject } from "@chemdraft/chem-core";
import {
  expandNativeMoleculeLabelGroups, moleculeSmiles, nativeMoleculeUnspellableLabels, nativeSingleBondGraphMetadata,
  nativeSingleHeavyElementLabelValence, type ComputeStructureIdentifiers
} from "@chemdraft/document-workflow-core";
import { nativeBondOrderResolution } from "@chemdraft/layout-engine";

/**
 * Clean Up's stereo guard (AGENTS.md section 7: Clean Up moves coordinates only).
 *
 * Every structure Clean Up would change is read twice, as drawn and as laid out, with the reading
 * the user gets from Copy As SMILES: RDKit's isomeric SMILES of the molfile the SMILES export
 * writes (`moleculeSmiles`, the export itself, run through a recorder). The RDKit graph behind
 * those SMILES is read too, atom by atom and bond by bond in the export's own atom order (the drawn
 * atoms first, in document order, then the atoms of any abbreviation): each atom's chiral tag and
 * each double bond's cis/trans. If the SMILES, any atom's tag or any bond's cis/trans differ, the
 * structure keeps its drawing and the status names what would have changed: "it would reverse the
 * E/Z geometry of its N2=C3 double bond", "it would invert the stereocenter at C2". Comparing atom
 * by atom catches what the canonical SMILES cannot: a meso compound whose two centers both invert
 * reads the same SMILES. A structure whose stereo cannot be read that way (RDKit did not load, a
 * query bond, a structure RDKit cannot parse) is kept as drawn too, and the status says why. Atoms
 * are named as the canvas's "Show atom numbers" numbers them: element (or label) and 1-based index.
 *
 * Which structures need the reading is judged on the exported molecule too, never on the drawn
 * graph (`cleanUpExportCarriesStereo`): abbreviations written out, aromatic bonds as the Kekule
 * double bonds the export writes.
 */

/** Why Clean Up kept a molecule as drawn: its stereo would change, its stereo could not be read,
 *  or its layout would be worse than the drawing. */
export type CleanUpRefusal = "changed" | "unchecked" | "layout";

/** One molecule Clean Up kept as drawn. */
export interface CleanUpSkip {
  objectId: string;
  reason: CleanUpRefusal;
  /** What tidying it would have done, or why it could not be checked: the end of the status
   *  sentence that names the structure ("it would invert the stereocenter at C2"). */
  detail: string;
}

/** A structure's stereo as Copy As SMILES exports it. */
export interface CleanUpStereoReading {
  /** The isomeric SMILES Copy As SMILES writes. */
  smiles: string;
  /** Tetrahedral centers RDKit reads, by export atom index: RDKit's chiral tag, relative to the
   *  order of the atom's bonds in the export molfile (the same before and after a layout). */
  centers: ReadonlyMap<number, string>;
  /** Double bonds RDKit reads stereo for, keyed "i-j" by export atom indices (i < j): "cis" or
   *  "trans" between the lowest-indexed other neighbor at each end, or RDKit's own word ("either"
   *  for a double bond drawn with a substituent in line). */
  doubleBonds: ReadonlyMap<string, string>;
  /** Export atom index to the drawn atom's name ("C2"); an abbreviation's atoms are named by the
   *  drawn atom that carries the label. */
  atomNames: readonly string[];
  /** The molblock the export handed RDKit for this reading. */
  molblock: string;
}

export type CleanUpStereoReadResult = { ok: true; reading: CleanUpStereoReading } | { ok: false; detail: string };
/** Reads one structure's stereo as Copy As SMILES exports it. Never throws. */
export type CleanUpStereoReader = (molecule: MoleculeObject) => Promise<CleanUpStereoReadResult>;

/** The status detail for a structure whose stereo reader could not be loaded at all. */
export const CLEAN_UP_STEREO_READER_UNAVAILABLE =
  "its stereochemistry couldn't be checked: RDKit, which reads it for Copy As SMILES, did not load";

interface RdkitStereoJson {
  molecules?: { atoms?: { stereo?: string }[]; bonds?: { atoms?: number[]; stereo?: string; stereoAtoms?: number[] }[] }[];
}

/**
 * The reader for `compute` (RDKit's `computeStructureIdentifiers`, what Copy As SMILES uses) and
 * `parse` (RDKit's JSON for the very molblock the export handed it, parsed the same way: explicit
 * hydrogens kept). Results are cached per molecule object.
 */
export function createCleanUpStereoReader(
  compute: ComputeStructureIdentifiers, parse: (molblock: string) => string | undefined
): CleanUpStereoReader {
  const cache = new WeakMap<MoleculeObject, Promise<CleanUpStereoReadResult>>();
  return molecule => {
    let result = cache.get(molecule);
    if (!result) {
      result = readCleanUpStereo(molecule, compute, parse);
      cache.set(molecule, result);
    }
    return result;
  };
}

async function readCleanUpStereo(
  molecule: MoleculeObject, compute: ComputeStructureIdentifiers, parse: (molblock: string) => string | undefined
): Promise<CleanUpStereoReadResult> {
  const unreadable = molecule.bonds.some(bond => bond.order === "unknown")
    ? "its stereochemistry couldn't be checked: it has a bond of unknown order, which RDKit cannot read"
    : "its stereochemistry couldn't be checked: RDKit could not read it";
  try {
    // The export records the molblock it handed RDKit and the SMILES RDKit wrote for it. Only that
    // route writes stereo; the native fallback writes none, so it cannot stand for the export.
    let molblock: string | undefined, engineSmiles: string | undefined;
    const recorded: ComputeStructureIdentifiers = async (input, options) => {
      const identifiers = await compute(input, options);
      molblock = input;
      engineSmiles = identifiers?.smiles;
      return identifiers;
    };
    const smiles = await moleculeSmiles(molecule, 0, [], recorded);
    if (!molblock?.includes("M  END") || !engineSmiles || smiles !== engineSmiles) return { ok: false, detail: unreadable };
    const json = parse(molblock);
    const graph = json ? (JSON.parse(json) as RdkitStereoJson).molecules?.[0] : undefined;
    if (!graph?.atoms) return { ok: false, detail: unreadable };
    const centers = new Map<number, string>();
    graph.atoms.forEach((atom, index) => { if (atom.stereo) centers.set(index, atom.stereo); });
    const neighbors = graph.atoms.map(() => [] as number[]);
    for (const bond of graph.bonds ?? []) {
      const [a, b] = bond.atoms ?? [];
      if (a === undefined || b === undefined) continue;
      neighbors[a]?.push(b);
      neighbors[b]?.push(a);
    }
    const doubleBonds = new Map<string, string>();
    for (const bond of graph.bonds ?? []) {
      const [a, b] = bond.atoms ?? [];
      if (a === undefined || b === undefined || !bond.stereo) continue;
      doubleBonds.set(`${Math.min(a, b)}-${Math.max(a, b)}`, normalizedBondStereo(a, b, bond.stereo, bond.stereoAtoms, neighbors));
    }
    return { ok: true, reading: { smiles, centers, doubleBonds, atomNames: exportAtomNames(molecule, graph.atoms.length), molblock } };
  } catch {
    return { ok: false, detail: unreadable };
  }
}

/** "cis" or "trans" between the lowest-indexed other neighbor at each end of the bond a=b, so two
 *  readings that chose different reference atoms still compare. */
function normalizedBondStereo(
  a: number, b: number, stereo: string, stereoAtoms: readonly number[] | undefined, neighbors: readonly (readonly number[])[]
): string {
  if ((stereo !== "cis" && stereo !== "trans") || stereoAtoms?.length !== 2) return stereo;
  let parity = stereo === "cis" ? 0 : 1;
  for (const [end, other] of [[a, b], [b, a]] as const) {
    const others = (neighbors[end] ?? []).filter(atom => atom !== other);
    const reference = Math.min(...others);
    const chosen = stereoAtoms.find(atom => others.includes(atom));
    if (chosen === undefined) return stereo;
    if (chosen !== reference) parity ^= 1;
  }
  return parity === 0 ? "cis" : "trans";
}

/** Export atom index to the name the status uses. */
function exportAtomNames(molecule: MoleculeObject, count: number): string[] {
  const drawn = molecule.atoms.map((atom, index) => `${atom.element}${index + 1}`);
  if (count <= drawn.length) return drawn.slice(0, count);
  const { molecule: expanded, expansions } = expandNativeMoleculeLabelGroups(molecule);
  const drawnIndex = new Map(molecule.atoms.map((atom, index) => [atom.id, index]));
  const host = new Map(expansions.flatMap(expansion => expansion.atomIds.map(id => [id, expansion.atomId] as const)));
  return Array.from({ length: count }, (_, index) => {
    if (index < drawn.length) return drawn[index]!;
    const hostIndex = drawnIndex.get(host.get(expanded.atoms[index]?.id ?? "") ?? "");
    return hostIndex === undefined ? `atom ${index + 1}` : drawn[hostIndex]!;
  });
}

/** A guard refusal: the reason and the status detail that names what would change. */
export interface CleanUpStereoVerdict {
  reason: "changed" | "unchecked";
  detail: string;
}

/**
 * Whether `after` (Clean Up's layout) may replace `before` (the drawing). Undefined when Copy As
 * SMILES writes the same isomeric SMILES for both and RDKit reads the same chiral tag at every atom
 * and the same cis/trans at every double bond. Otherwise "changed" with a detail naming each stereo
 * element that would change, or "unchecked" when either drawing cannot be read (or there is no
 * reader): the caller keeps the drawing either way.
 */
export async function cleanUpStereoVerdict(
  before: MoleculeObject, after: MoleculeObject, reader: CleanUpStereoReader | undefined
): Promise<CleanUpStereoVerdict | undefined> {
  if (!reader) return { reason: "unchecked", detail: CLEAN_UP_STEREO_READER_UNAVAILABLE };
  const drawn = await reader(before);
  if (!drawn.ok) return { reason: "unchecked", detail: drawn.detail };
  const laidOut = await reader(after);
  if (!laidOut.ok) return { reason: "unchecked", detail: laidOut.detail };
  const was = drawn.reading, now = laidOut.reading;
  if (was.smiles === now.smiles && sameEntries(was.centers, now.centers) && sameEntries(was.doubleBonds, now.doubleBonds)) return undefined;
  return { reason: "changed", detail: stereoChangeDetail(was, now) };
}

function sameEntries<K>(a: ReadonlyMap<K, string>, b: ReadonlyMap<K, string>): boolean {
  return a.size === b.size && [...a].every(([key, value]) => b.get(key) === value);
}

/**
 * The molblock Copy As SMILES hands RDKit for `molecule` (`moleculeSmiles`' engine route), written
 * the same way: abbreviations written out as their atoms, aromatic bonds as the Kekule orders the
 * export resolves, wedges, hashes, wavy bonds and crossed double bonds as bond stereo flags. The one
 * difference: a query bond is written as bond type 8 here, where the export refuses it (and the
 * reader then reports the structure unchecked). Throws when the export cannot be written at all.
 */
export function cleanUpExportMolblock(molecule: MoleculeObject): string {
  const expanded = expandNativeMoleculeLabelGroups(molecule);
  const placeholderAtoms = new Map(expanded.placeholderAtoms);
  for (const atom of expanded.molecule.atoms) {
    const spelled = nativeSingleHeavyElementLabelValence(atom.element);
    if ((atom.markRadicals ?? 0) > 0 && spelled && spelled.element !== atom.element) {
      placeholderAtoms.set(atom.id, "it carries radical electrons, so its stated hydrogen count cannot be preserved");
    }
  }
  return moleculeToMolfileV2000(expanded.molecule, {
    unknownBondOrders: "any",
    fromDocFrame: true,
    warnings: [],
    messageFormat: "SMILES",
    spellLabel: nativeSingleHeavyElementLabelValence,
    kekuleBondOrders: nativeBondOrderResolution(expanded.molecule.atoms, expanded.molecule.bonds).kekuleOrders,
    placeholderAtoms
  }).contents;
}

/** RDKit reads no cis/trans for a double bond in a ring of fewer atoms than this
 *  (its `minRingSizeForDoubleBondStereo`). */
const RDKIT_MIN_RING_SIZE_FOR_DOUBLE_BOND_STEREO = 8;

/**
 * True when RDKit could read stereo from the coordinates of the molblock Copy As SMILES exports for
 * `molecule` (`cleanUpExportMolblock`), so a layout could change it: the export has a bond stereo
 * flag (a wedge, a hash, a wavy bond or a crossed double bond), or a double bond (an aromatic bond
 * the export writes as a Kekule double bond included, and one it leaves aromatic for RDKit to
 * resolve) with another neighbor at each end, abbreviation atoms counted, outside every ring of
 * fewer than eight atoms. RDKit reads tetrahedral stereo from a 2D molblock only through bond stereo
 * flags and cis/trans only from such double bonds, so a structure with neither has nothing Clean Up
 * can change. Judged on the exported molecule, never on the drawn graph. When the export cannot be
 * written (more than 999 atoms or bonds), true unless the structure, abbreviations written out, has
 * no double, aromatic or query bond and no stereo bond style at all; the reading then decides, and
 * reports such a structure unchecked. Cached per molecule object.
 */
export function cleanUpExportCarriesStereo(molecule: MoleculeObject): boolean {
  let carries = exportCarriesStereo.get(molecule);
  if (carries === undefined) {
    carries = readExportCarriesStereo(molecule);
    exportCarriesStereo.set(molecule, carries);
  }
  return carries;
}

const exportCarriesStereo = new WeakMap<MoleculeObject, boolean>();

function readExportCarriesStereo(molecule: MoleculeObject): boolean {
  let lines: string[];
  try {
    lines = cleanUpExportMolblock(molecule).split("\n");
  } catch {
    try {
      return expandNativeMoleculeLabelGroups(molecule).molecule.bonds.some(bond => (bond.order !== "single" && bond.order !== "triple") ||
        bond.stereo !== undefined || ["wedge", "hashed", "wavy"].includes(bond.display?.bondStyle ?? ""));
    } catch {
      return true;
    }
  }
  const field = (line: string, column: number) => Number(line.slice(column * 3, column * 3 + 3));
  const atomCount = field(lines[3] ?? "", 0), bondCount = field(lines[3] ?? "", 1);
  if (!Number.isInteger(atomCount) || !Number.isInteger(bondCount)) return true;
  const bonds = lines.slice(4 + atomCount, 4 + atomCount + bondCount)
    .map(line => ({ from: field(line, 0) - 1, to: field(line, 1) - 1, type: field(line, 2), stereo: field(line, 3) }));
  if (bonds.length !== bondCount || bonds.some(bond => ![bond.from, bond.to, bond.type, bond.stereo].every(Number.isInteger) ||
    bond.from < 0 || bond.from >= atomCount || bond.to < 0 || bond.to >= atomCount)) return true;
  if (bonds.some(bond => bond.stereo !== 0)) return true;
  const neighbors = Array.from({ length: atomCount }, () => [] as number[]);
  for (const bond of bonds) {
    neighbors[bond.from]!.push(bond.to);
    neighbors[bond.to]!.push(bond.from);
  }
  /** True when `from` and `to` are joined, without their own bond, by a path closing a ring of
   *  fewer than eight atoms. */
  const inSmallRing = (from: number, to: number) => {
    const distance = new Map([[from, 0]]);
    const queue = [from];
    for (let i = 0; i < queue.length; i++) {
      const atom = queue[i]!, steps = distance.get(atom)!;
      if (steps + 2 >= RDKIT_MIN_RING_SIZE_FOR_DOUBLE_BOND_STEREO) continue;
      for (const next of neighbors[atom]!) {
        if (atom === from && next === to) continue;
        if (next === to) return true;
        if (!distance.has(next)) {
          distance.set(next, steps + 1);
          queue.push(next);
        }
      }
    }
    return false;
  };
  return bonds.some(bond => (bond.type === 2 || bond.type === 4) &&
    neighbors[bond.from]!.length >= 2 && neighbors[bond.to]!.length >= 2 && !inSmallRing(bond.from, bond.to));
}

/** Each stereo element the two readings disagree on, as the end of a status sentence. */
function stereoChangeDetail(was: CleanUpStereoReading, now: CleanUpStereoReading): string {
  const name = (index: number) => was.atomNames[index] ?? `atom ${index + 1}`;
  const changes: string[] = [];
  const bondKeys = [...new Set([...was.doubleBonds.keys(), ...now.doubleBonds.keys()])]
    .sort((p, q) => { const [a, b] = p.split("-").map(Number), [c, d] = q.split("-").map(Number); return a! - c! || b! - d!; });
  // Only cis/trans and cw/ccw are a defined geometry; RDKit's other words ("either" for a bond
  // drawn in line, an unknown center) define none.
  const defined = (value: string | undefined, kinds: readonly string[]) => value !== undefined && kinds.includes(value);
  for (const key of bondKeys) {
    const before = was.doubleBonds.get(key), after = now.doubleBonds.get(key);
    if (before === after) continue;
    const [a, b] = key.split("-").map(Number);
    const bond = `its ${name(a!)}=${name(b!)} double bond`;
    const wasDefined = defined(before, ["cis", "trans"]), nowDefined = defined(after, ["cis", "trans"]);
    if (wasDefined && nowDefined) changes.push(`reverse the E/Z geometry of ${bond}`);
    else if (nowDefined) changes.push(`give ${bond} an E/Z geometry it is not drawn with`);
    else if (wasDefined) changes.push(`lose the E/Z geometry of ${bond}`);
    else changes.push(`change how the E/Z geometry of ${bond} is read`);
  }
  const centerKeys = [...new Set([...was.centers.keys(), ...now.centers.keys()])].sort((a, b) => a - b);
  for (const index of centerKeys) {
    const before = was.centers.get(index), after = now.centers.get(index);
    if (before === after) continue;
    const wasDefined = defined(before, ["cw", "ccw"]), nowDefined = defined(after, ["cw", "ccw"]);
    if (wasDefined && nowDefined) changes.push(`invert the stereocenter at ${name(index)}`);
    else if (nowDefined) changes.push(`make ${name(index)} a stereocenter it is not drawn as`);
    else if (wasDefined) changes.push(`lose the stereocenter at ${name(index)}`);
    else changes.push(`change how the stereocenter at ${name(index)} is read`);
  }
  if (changes.length === 0) return "tidying it would have changed the stereochemistry Copy As SMILES writes for it";
  const shown = changes.length > 4 ? [...changes.slice(0, 3), `change ${changes.length - 3} more stereo elements`] : changes;
  return `it would ${shown.length === 1 ? shown[0] : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`}`;
}

/**
 * How the status names each structure in `molecules` (a Clean Up's targets): its molecular formula,
 * with any R group, placeholder or abbreviation it is drawn with ("C13H19 with R1"), and, when
 * another target reads the same, where it is among them ("the leftmost C14H22").
 */
export function cleanUpStructureNames(molecules: readonly MoleculeObject[]): Map<string, string> {
  const base = new Map(molecules.map(molecule => [molecule.id, cleanUpStructureBaseName(molecule)]));
  const names = new Map<string, string>();
  const groups = new Map<string, MoleculeObject[]>();
  for (const molecule of molecules) {
    const key = base.get(molecule.id)!;
    groups.set(key, [...(groups.get(key) ?? []), molecule]);
  }
  for (const [label, group] of groups) {
    if (group.length === 1) { names.set(group[0]!.id, label); continue; }
    const centers = group.map(molecule => {
      const n = Math.max(1, molecule.atoms.length);
      return { id: molecule.id, x: molecule.atoms.reduce((sum, atom) => sum + atom.x, 0) / n,
        y: molecule.atoms.reduce((sum, atom) => sum + atom.y, 0) / n };
    });
    const spread = (axis: "x" | "y") => Math.max(...centers.map(c => c[axis])) - Math.min(...centers.map(c => c[axis]));
    const horizontal = spread("x") >= spread("y");
    const axis = horizontal ? "x" : "y";
    const ordered = [...centers].sort((p, q) => p[axis] - q[axis]);
    const [first, last, from] = horizontal ? ["leftmost", "rightmost", "left"] : ["topmost", "bottommost", "top"];
    ordered.forEach((center, rank) => {
      names.set(center.id, rank === 0 ? `the ${first} ${label}` : rank === ordered.length - 1 ? `the ${last} ${label}`
        : `the ${ORDINALS[rank] ?? `${rank + 1}th`} ${label} from the ${from}`);
    });
  }
  return names;
}

const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];

/** A structure's formula and the drawn labels the formula does not show. */
function cleanUpStructureBaseName(molecule: MoleculeObject): string {
  let formula: string | undefined;
  let labels: string[] = [];
  try {
    formula = nativeSingleBondGraphMetadata(molecule.atoms, molecule.bonds).formula || undefined;
    labels = [...new Set([...nativeMoleculeUnspellableLabels(molecule),
      ...expandNativeMoleculeLabelGroups(molecule).expansions.map(expansion => expansion.label)])];
  } catch {
    // A structure the formula writer cannot read is still named, by its size.
  }
  const head = formula ?? `the ${molecule.atoms.length}-atom structure`;
  return labels.length ? `${head} with ${labels.join(", ")}` : head;
}

/** Most structures one status names, sentence by sentence. */
const CLEAN_UP_SKIPS_NAMED = 3;

/**
 * The status for the structures Clean Up kept as drawn, one sentence each, naming the structure
 * among `molecules` (the Clean Up's targets as drawn); undefined when none were kept.
 */
export function cleanUpSkipStatus(skipped: readonly CleanUpSkip[], molecules: readonly MoleculeObject[]): string | undefined {
  const unique = skipped.filter((entry, index) => skipped.findIndex(other => other.objectId === entry.objectId) === index);
  if (unique.length === 0) return undefined;
  const names = cleanUpStructureNames(molecules);
  const sentences = unique.slice(0, CLEAN_UP_SKIPS_NAMED)
    .map(entry => `Clean Up left ${names.get(entry.objectId) ?? "a structure"} unchanged: ${entry.detail}.`);
  const more = unique.length - CLEAN_UP_SKIPS_NAMED;
  if (more > 0) sentences.push(`It also left ${more} more ${more === 1 ? "structure" : "structures"} unchanged.`);
  return sentences.join(" ");
}

/**
 * The reader Clean Up uses in the app: RDKit, loaded on first use (never at startup, AGENTS.md
 * section 13), through the same loader and identifier route as Copy As SMILES. Undefined when
 * RDKit cannot be loaded; the caller then keeps every structure that may carry stereo as drawn.
 */
export async function loadCleanUpStereoReader(): Promise<CleanUpStereoReader | undefined> {
  try {
    const { registerRdkitWasmLoader } = await import("./rdkitWasmLoader");
    registerRdkitWasmLoader();
    const [{ computeStructureIdentifiers }, { ensureRdkit }] = await Promise.all([
      import("@chemdraft/rdkit-adapter/identifiers"), import("@chemdraft/rdkit-adapter")
    ]);
    const rdkit = await ensureRdkit();
    return createCleanUpStereoReader(computeStructureIdentifiers, molblock => {
      const mol = rdkit.get_mol(molblock, JSON.stringify({ removeHs: false }));
      if (!mol) return undefined;
      try {
        return mol.get_json?.();
      } finally {
        mol.delete();
      }
    });
  } catch {
    return undefined;
  }
}
