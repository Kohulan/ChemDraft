#!/usr/bin/env node
// Proves that a change only MOVED top-level declarations out of apps/desktop/src/MainWindow.tsx into
// apps/desktop/src/documentWindow/: every declaration keeps its text and the comments above it,
// every name it uses resolves to the same binding, MainWindow.tsx keeps its older imports and its
// export surface, files that already existed are untouched, and nothing in the split folder imports
// MainWindow.tsx. Needs only node and the repository's `typescript` package. It shares no code with
// the generator that produces the moves (scripts/split/move-toplevel.mjs): the two meet only in the
// TypeScript parser.
//
//   node scripts/split/verify-toplevel-move.mjs --base <git-ref> [--head <git-ref>] [--list] [--typescript <dir>]
//   node scripts/split/verify-toplevel-move.mjs --base-root <dir> --head-root <dir> [--list] [--typescript <dir>]
//
// Without --head the working tree (tracked and untracked files) is the head side. stdout line 1 is a
// JSON summary; then one ORPHANED line per older import that lost every value use in
// MainWindow.tsx; with --list one MOVED line per moved declaration. Errors go to stderr as
// `FAIL <message>`. Exit 0: a pure move. Exit 1: at least one error. Exit 2: a usage or input
// problem, reported as one `USAGE <reason>` line on stderr with stdout empty.
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MAIN = "apps/desktop/src/MainWindow.tsx";
export const SPLIT_DIR = "apps/desktop/src/documentWindow";

const MAIN_MODULE = MAIN.replace(/\.tsx?$/, "");

/** The rule of mainWindowSourceFiles() in apps/desktop/src/testSupport/mainWindowSources.ts. */
export function isSplitSource(name) {
  return /\.tsx?$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name) && !/\.d\.ts$/.test(name);
}

class InputError extends Error {
  constructor(message) {
    super(message);
    this.name = "InputError";
  }
}

/** Plain code-unit order: the same on every machine and locale. */
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const mainFirst = (a, b) => (a === MAIN ? -1 : b === MAIN ? 1 : compare(a, b));
const inSplitFolder = file => file.startsWith(SPLIT_DIR + "/");
const inSplitTarget = target => target === SPLIT_DIR || target.startsWith(SPLIT_DIR + "/");
const withoutExtension = file => file.replace(/\.tsx?$/, "");
const isRelative = specifier =>
  specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../");
const firstLine = text => String(text ?? "").trim().split(/\r?\n/)[0] ?? "";

function loadTypeScript(dir) {
  const from = path.resolve(dir ?? process.cwd());
  try {
    return createRequire(path.join(from, "noop.js"))("typescript");
  } catch {
    throw new InputError(`TypeScript not found from ${from} (pass --typescript <dir> naming a checkout whose node_modules holds it)`);
  }
}

// ---------------------------------------------------------------------------------------------
// Reading a side

/**
 * MainWindow.tsx and every regular file under the split folder, as Map<repo path with "/", text>.
 * `{ ref }` reads a commit, `{ root }` a directory, `{ workingTree: true }` the current directory
 * (tracked and untracked files alike). `cwd` may accompany `ref` and `workingTree`.
 */
export function readCorpus(source) {
  const modes = ["ref", "root", "workingTree"].filter(key => source?.[key] !== undefined && source[key] !== false);
  if (modes.length !== 1) throw new InputError("readCorpus needs exactly one of { ref }, { root } or { workingTree: true }");
  if (modes[0] === "ref") return readRef(String(source.ref), path.resolve(source.cwd ?? process.cwd()));
  if (modes[0] === "root") return readDisk(path.resolve(String(source.root)));
  return readDisk(path.resolve(source.cwd ?? process.cwd()));
}

function readDisk(root) {
  const files = new Map();
  const absolute = repoPath => path.join(root, ...repoPath.split("/"));
  const stat = file => {
    try {
      return lstatSync(file);
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return undefined;
      throw new InputError(`cannot read ${file}: ${error?.message ?? error}`);
    }
  };
  const read = (repoPath) => {
    try {
      return readFileSync(absolute(repoPath), "utf8");
    } catch (error) {
      throw new InputError(`cannot read ${repoPath} under ${root}: ${error?.message ?? error}`);
    }
  };
  const main = stat(absolute(MAIN));
  if (!main) throw new InputError(`${MAIN} missing under ${root}`);
  if (!main.isFile()) throw new InputError(`${MAIN} under ${root} is not a regular file`);
  files.set(MAIN, read(MAIN));
  const walk = folder => {
    let names;
    try {
      names = readdirSync(absolute(folder)).sort(compare);
    } catch (error) {
      throw new InputError(`cannot list ${folder} under ${root}: ${error?.message ?? error}`);
    }
    for (const name of names) {
      const child = `${folder}/${name}`;
      const info = stat(absolute(child));
      if (info?.isDirectory()) walk(child);
      else if (info?.isFile()) files.set(child, read(child));
      else throw new InputError(`${child} under ${root} is not a regular file or folder`);
    }
  };
  const split = stat(absolute(SPLIT_DIR));
  if (split) {
    if (!split.isDirectory()) throw new InputError(`${SPLIT_DIR} under ${root} is not a folder`);
    walk(SPLIT_DIR);
  }
  return files;
}

function readRef(ref, cwd) {
  if (!ref || ref.startsWith("-")) throw new InputError(`not a git ref: "${ref}"`);
  const git = (args, what) => {
    try {
      return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      throw new InputError(`${what}: git ${args.join(" ")} failed: ${firstLine(error?.stderr) || firstLine(error?.message)}`);
    }
  };
  const commit = git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], `cannot resolve ${ref}`).trim();
  if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new InputError(`cannot resolve ${ref} to a commit`);
  const listing = git(["ls-tree", "-r", "-z", "--full-tree", commit, "--", MAIN, SPLIT_DIR], `cannot list ${ref}`);
  const entries = [];
  for (const record of listing.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    const [mode, type, object] = record.slice(0, tab).split(" ");
    const file = record.slice(tab + 1);
    if (file !== MAIN && !inSplitFolder(file)) continue;
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) {
      throw new InputError(`${file} at ${ref} is not a regular file (mode ${mode})`);
    }
    entries.push([file, object]);
  }
  if (!entries.some(([file]) => file === MAIN)) throw new InputError(`${MAIN} missing at ${ref}`);
  const files = new Map();
  for (const [file, object] of entries.sort((a, b) => mainFirst(a[0], b[0]))) {
    files.set(file, git(["cat-file", "blob", object], `cannot read ${file} at ${ref}`));
  }
  return files;
}

// ---------------------------------------------------------------------------------------------
// Parsing and inventory

/** One program per side: no lib, no module resolution. Only names are resolved, never types. */
function analyse(ts, files) {
  const paths = [...files.keys()].filter(file => file === MAIN || (inSplitFolder(file) && isSplitSource(file))).sort(mainFirst);
  const sources = new Map();
  for (const file of paths) {
    const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    sources.set(file, ts.createSourceFile("/" + file, files.get(file), ts.ScriptTarget.ESNext, true, kind));
  }
  const byName = new Map([...sources.values()].map(sf => [sf.fileName, sf]));
  const options = {
    noResolve: true, noLib: true, jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext, types: [], isolatedModules: true, noEmit: true
  };
  const host = {
    getSourceFile: name => byName.get(name), fileExists: name => byName.has(name),
    readFile: name => byName.get(name)?.text, getDefaultLibFileName: () => "/lib.d.ts", writeFile: () => {},
    getCurrentDirectory: () => "/", getCanonicalFileName: name => name, useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n", getDirectories: () => []
  };
  const program = ts.createProgram([...byName.keys()], options, host);
  const moduleToFile = new Map();
  const duplicateModules = [];
  for (const file of paths) {
    const module = withoutExtension(file);
    if (moduleToFile.has(module)) duplicateModules.push(module);
    else moduleToFile.set(module, file);
  }
  return { ts, files, sources, program, checker: program.getTypeChecker(), moduleToFile, duplicateModules };
}

const repoPathOf = sf => sf.fileName.slice(1);

/** A relative specifier as a repo path without .ts/.tsx; a package specifier verbatim. */
function resolveSpecifier(fromFile, specifier) {
  return isRelative(specifier) ? withoutExtension(path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier))) : specifier;
}

const modifiersOf = (ts, st) => (ts.canHaveModifiers?.(st) ? ts.getModifiers(st) : st.modifiers) ?? [];
const hasModifier = (ts, st, kind) => modifiersOf(ts, st).some(m => m.kind === kind);

function isDeclaration(ts, st) {
  return ts.isFunctionDeclaration(st) || ts.isVariableStatement(st) || ts.isTypeAliasDeclaration(st) ||
    ts.isInterfaceDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st);
}

function bindingNames(ts, name, out = []) {
  if (ts.isIdentifier(name)) out.push(name.text);
  else for (const element of name.elements) if (!ts.isOmittedExpression(element)) bindingNames(ts, element.name, out);
  return out;
}

function declarationNames(ts, st) {
  if (ts.isVariableStatement(st)) return st.declarationList.declarations.flatMap(d => bindingNames(ts, d.name));
  return st.name ? [st.name.text] : [];
}

/** The meanings a declaration provides: "type", "value", or both for a class or an enum. */
function meaningsOf(ts, st) {
  if (ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st)) return new Set(["type"]);
  if (ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) return new Set(["type", "value"]);
  return new Set(["value"]);
}

/**
 * Declaration text from its first token to its end, with exactly two normalisations: a leading
 * `export ` modifier is dropped, and the path inside the quotes of a relative `import("…")` or
 * `import("…")` type argument becomes the repo path it names. Quotes and every other byte stay.
 */
function normalisedText(ts, st, sf, file) {
  const start = st.getStart(sf);
  const edits = [];
  const visit = node => {
    let literal;
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) literal = node.arguments[0];
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) literal = node.argument.literal;
    if (literal && ts.isStringLiteralLike(literal) && isRelative(literal.text)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), literal.text));
      edits.push([literal.getStart(sf) + 1 - start, literal.end - 1 - start, `<repo>/${target}`]);
    }
    ts.forEachChild(node, visit);
  };
  visit(st);
  let text = sf.text.slice(start, st.end);
  for (const [from, to, replacement] of edits.sort((a, b) => b[0] - a[0])) text = text.slice(0, from) + replacement + text.slice(to);
  const first = modifiersOf(ts, st)[0];
  if (first?.kind === ts.SyntaxKind.ExportKeyword && text.startsWith("export ")) text = text.slice("export ".length);
  return text;
}

/**
 * Every comment between the previous statement and a declaration (including one on the previous
 * statement's last line, where `// @ts-expect-error` would reach the declaration's first line), then
 * any comment after the declaration on its own last line.
 */
function attachedComments(ts, st, sf) {
  const slice = ranges => (ranges ?? []).map(r => sf.text.slice(r.pos, r.end));
  const before = st.pos === 0 ? slice(ts.getLeadingCommentRanges(sf.text, 0))
    : [...slice(ts.getTrailingCommentRanges(sf.text, st.pos)), ...slice(ts.getLeadingCommentRanges(sf.text, st.pos))];
  return JSON.stringify([before, slice(ts.getTrailingCommentRanges(sf.text, st.end))]);
}

const lineOf = (sf, pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;

/** Every top-level statement of a side, classified. Declarations get a stable key. */
function inventory(side) {
  const { ts } = side;
  const decls = new Map(), byNode = new Map(), order = new Map(), imports = new Map(), importByNode = new Map();
  const importStatements = new Map();
  const declsByFileName = new Map(), problems = [], counts = new Map();
  for (const [file, sf] of side.sources) {
    order.set(file, []);
    const fileImports = [], fileStatements = [];
    imports.set(file, fileImports);
    importStatements.set(file, fileStatements);
    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st)) {
        const specifier = ts.isStringLiteralLike(st.moduleSpecifier) ? st.moduleSpecifier.text : st.moduleSpecifier.getText(sf);
        const clause = st.importClause;
        const statement = { node: st, file, specifier, target: resolveSpecifier(file, specifier), typeOnly: !!clause?.isTypeOnly, bindings: [] };
        const add = (local, imported, typeOnly, node) => {
          const binding = { local, imported, typeOnly, node, statement, target: statement.target };
          statement.bindings.push(binding);
          fileImports.push(binding);
          importByNode.set(node, binding);
        };
        if (!clause) problems.push(`${file}: side-effect import "${specifier}"`);
        else {
          if (clause.name) add(clause.name.text, "default", clause.isTypeOnly, clause);
          const named = clause.namedBindings;
          if (named && ts.isNamespaceImport(named)) add(named.name.text, "*", clause.isTypeOnly, named);
          if (named && ts.isNamedImports(named)) {
            for (const element of named.elements) {
              add(element.name.text, (element.propertyName ?? element.name).text, clause.isTypeOnly || element.isTypeOnly, element);
            }
          }
        }
        fileStatements.push(statement);
      } else if (isDeclaration(ts, st)) {
        const names = declarationNames(ts, st);
        const space = ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st) ? "type" : "value";
        const baseKey = `${space}:${names.join(",")}`;
        const n = counts.get(baseKey) ?? 0;
        counts.set(baseKey, n + 1);
        const key = n ? `${baseKey}#${n}` : baseKey;
        const start = st.getStart(sf);
        const record = {
          key, file, names, space, meanings: meaningsOf(ts, st), node: st, sf,
          exported: hasModifier(ts, st, ts.SyntaxKind.ExportKeyword),
          isDefault: hasModifier(ts, st, ts.SyntaxKind.DefaultKeyword),
          text: normalisedText(ts, st, sf, file), comments: attachedComments(ts, st, sf),
          lines: lineOf(sf, st.end) - lineOf(sf, start) + 1,
          mutable: ts.isVariableStatement(st) && !(st.declarationList.flags & ts.NodeFlags.Const)
        };
        decls.set(key, record);
        byNode.set(st, record);
        order.get(file).push(key);
        for (const name of names) {
          const index = `${file}\0${name}`;
          declsByFileName.set(index, [...(declsByFileName.get(index) ?? []), record]);
        }
      } else if (ts.isExportDeclaration(st) || ts.isExportAssignment(st)) {
        if (file !== MAIN) problems.push(`${file}: export statement in a split file (declare names with \`export\` instead)`);
      } else {
        problems.push(`${file}:${lineOf(sf, st.getStart(sf))}: top-level statement that is neither an import nor a declaration`);
      }
    }
  }
  return { decls, byNode, order, imports, importStatements, importByNode, declsByFileName, problems };
}

// ---------------------------------------------------------------------------------------------
// Bindings

/** Identifiers that name a member, a label or a specifier, not a binding in scope. */
function isMemberName(ts, n) {
  const p = n.parent;
  if (!p) return false;
  return (ts.isPropertyAccessExpression(p) && p.name === n) || (ts.isQualifiedName(p) && p.right === n) ||
    ((ts.isPropertyAssignment(p) || ts.isPropertySignature(p) || ts.isPropertyDeclaration(p) || ts.isMethodSignature(p) ||
      ts.isMethodDeclaration(p) || ts.isEnumMember(p) || ts.isJsxAttribute(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p) ||
      ts.isNamedTupleMember(p)) && p.name === n) ||
    (ts.isBindingElement(p) && p.propertyName === n) || (ts.isImportTypeNode(p) && p.qualifier === n) ||
    ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p) ||
    (ts.isJsxNamespacedName?.(p) ?? false) || ts.isMetaProperty(p);
}

/** "value" for a run-time use, "typeof" for a value named inside a type, "type" for a type. */
function usage(ts, node) {
  let child = node;
  for (let p = node.parent; p && !ts.isSourceFile(p); child = p, p = p.parent) {
    if (ts.isTypeQueryNode(p)) return "typeof";
    if (ts.isExpressionWithTypeArguments(p)) {
      if (child !== p.expression) return "type";
      if (ts.isHeritageClause(p.parent)) {
        return p.parent.token === ts.SyntaxKind.ExtendsKeyword && ts.isClassLike(p.parent.parent) ? "value" : "type";
      }
      continue;
    }
    if (ts.isTypeNode(p)) return "type";
    if ((ts.isTypeAliasDeclaration(p) || ts.isInterfaceDeclaration(p)) && p.name === child) return "type";
    if (ts.isTypeParameterDeclaration(p)) return "type";
  }
  return "value";
}
const spaceOfUse = meaning => (meaning === "type" ? "type" : "value");
const topStatement = node => { while (node.parent && node.parent.parent) node = node.parent; return node; };

/** What an import binding names, in the given meaning. */
function describeImport(side, inv, binding, meaning) {
  const note = meaning === "value" && binding.typeOnly ? " (type-only import)" : "";
  if (inSplitTarget(binding.target)) {
    const file = side.moduleToFile.get(binding.target);
    if (!file) return [`missing:${binding.target}#${binding.imported}${note}`];
    const found = (inv.declsByFileName.get(`${file}\0${binding.imported}`) ?? []).filter(d => d.meanings.has(spaceOfUse(meaning)));
    if (!found.length) return [`missing:${file}#${binding.imported}${note}`];
    return found.map(d => `decl:${d.key}${d.exported ? "" : " (not exported)"}${note}`);
  }
  if (binding.target === MAIN_MODULE) return [`mainwindow:${binding.imported}`];
  return [`ext:${binding.target}#${binding.imported}${note}`];
}

/** One entry per identifier use in a declaration, in source order: { text, binding, meaning, imports }. */
function bindingSequence(side, inv, record) {
  if (record.sequence) return record.sequence;
  const { ts, checker } = side;
  const out = [];
  const visit = node => {
    if (ts.isIdentifier(node) && !isMemberName(ts, node)) {
      const meaning = usage(ts, node);
      const symbol = ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
        ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
      const declarations = symbol?.declarations ?? [];
      const targets = new Set(), imports = [];
      for (const declaration of declarations) {
        const dsf = declaration.getSourceFile();
        if (dsf !== record.sf) { targets.add(`foreign:${repoPathOf(dsf)}`); continue; }
        const top = topStatement(declaration);
        if (top === record.node) { targets.add("local"); continue; }
        if (ts.isImportDeclaration(top)) {
          const binding = inv.importByNode.get(declaration);
          if (!binding) { targets.add("import:unknown"); continue; }
          imports.push(binding);
          for (const target of describeImport(side, inv, binding, meaning)) targets.add(target);
          continue;
        }
        const other = inv.byNode.get(top);
        if (!other) targets.add(`statement:${ts.SyntaxKind[top.kind]}`);
        else if (other.meanings.has(spaceOfUse(meaning))) targets.add(`decl:${other.key}`);
      }
      const binding = !declarations.length ? "global" : targets.size ? [...targets].sort(compare).join(" + ") : "no declaration in this meaning";
      out.push({ text: node.text, binding, meaning, imports });
    }
    ts.forEachChild(node, visit);
  };
  visit(record.node);
  record.sequence = out;
  return out;
}

// ---------------------------------------------------------------------------------------------
// Export surface of MainWindow.tsx

function exportSurface(side, inv, report) {
  const { ts } = side;
  const sf = side.sources.get(MAIN);
  const surface = new Map();
  const add = (name, target) => surface.set(name, [...(surface.get(name) ?? []), target]);
  const mainImports = new Map(inv.imports.get(MAIN).map(b => [b.local, b]));
  for (const st of sf.statements) {
    const record = inv.byNode.get(st);
    if (record?.exported && !record.isDefault) {
      for (const name of record.names) for (const meaning of record.meanings) add(`${name} (${meaning})`, `decl:${record.key}`);
    }
    if (!ts.isExportDeclaration(st) || st.moduleSpecifier || !st.exportClause || !ts.isNamedExports(st.exportClause)) continue;
    for (const element of st.exportClause.elements) {
      const local = (element.propertyName ?? element.name).text;
      const exported = element.name.text;
      const typeOnly = st.isTypeOnly || element.isTypeOnly;
      const localDecls = inv.declsByFileName.get(`${MAIN}\0${local}`);
      const binding = mainImports.get(local);
      let targets = [];
      if (localDecls) targets = localDecls.map(d => ({ decl: d, file: MAIN }));
      else if (binding && inSplitTarget(binding.target)) {
        const file = side.moduleToFile.get(binding.target);
        const found = file ? inv.declsByFileName.get(`${file}\0${binding.imported}`) ?? [] : [];
        if (!found.length) {
          add(`${exported} (unresolved)`, `missing:${binding.target}#${binding.imported}`);
          report?.(`${MAIN}: export list entry "${exported}" names "${binding.imported}", which ${file ?? binding.target} does not declare`);
          continue;
        }
        targets = found.map(d => ({ decl: d, file, typeOnlyImport: binding.typeOnly }));
      } else if (binding) {
        add(`${exported} (external)`, `ext:${binding.target}#${binding.imported}${typeOnly || binding.typeOnly ? " (type-only)" : ""}`);
        continue;
      } else {
        add(`${exported} (unresolved)`, "unresolved");
        report?.(`${MAIN}: export list entry "${exported}" names "${local}", which is neither declared nor imported`);
        continue;
      }
      let valueMeaning = false;
      for (const { decl, file, typeOnlyImport } of targets) {
        if (decl.meanings.has("value")) valueMeaning = true;
        if (file !== MAIN && !decl.exported) report?.(`${MAIN}: re-exported "${exported}" is not exported by ${file} (${decl.key})`);
        if (decl.mutable) report?.(`${MAIN}: exported mutable binding ${exported} (${decl.key} in ${file})`);
        for (const meaning of decl.meanings) {
          const marks = (meaning === "value" && (typeOnly || typeOnlyImport) ? " (type-only)" : "") + (file !== MAIN && !decl.exported ? " (not exported)" : "");
          add(`${exported} (${meaning})`, `decl:${decl.key}${marks}`);
        }
      }
      if (!typeOnly && !valueMeaning) report?.(`${MAIN}: type "${exported}" re-exported without \`export type\``);
    }
  }
  return new Map([...surface].map(([name, list]) => [name, [...new Set(list)].sort(compare).join(" + ")]));
}

// ---------------------------------------------------------------------------------------------
// Comments in an import block

/** Every comment range of a file that starts before `limit`, in order. */
function commentsBefore(ts, sf, limit) {
  const ranges = new Map();
  const add = list => { for (const r of list ?? []) if (r.pos < limit) ranges.set(r.pos, r); };
  const text = sf.text;
  if (text.startsWith("#!")) ranges.set(0, { pos: 0, end: text.indexOf("\n") < 0 ? text.length : text.indexOf("\n") });
  add(ts.getLeadingCommentRanges(text, 0));
  const visit = node => {
    if (node.pos >= limit) return;
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return;
    add(ts.getLeadingCommentRanges(text, node.pos));
    add(ts.getTrailingCommentRanges(text, node.pos));
    add(ts.getLeadingCommentRanges(text, node.end));
    add(ts.getTrailingCommentRanges(text, node.end));
    for (const child of node.getChildren(sf)) visit(child);
  };
  visit(sf);
  return [...ranges.values()].sort((a, b) => a.pos - b.pos).map(r => text.slice(r.pos, r.end));
}

const lastImportEnd = (ts, sf) => sf.statements.filter(ts.isImportDeclaration).reduce((end, st) => Math.max(end, st.end), -1);

// ---------------------------------------------------------------------------------------------
// The proof

/**
 * Compares two sides, each a Map<repo path, text> as readCorpus returns it. Pure: no file or git
 * access. `options.typescript` may pass the TypeScript module; else it is loaded from
 * `options.typescriptDir` or the current directory.
 */
export function verifyCorpora(baseFiles, headFiles, options = {}) {
  const ts = options.typescript ?? loadTypeScript(options.typescriptDir);
  if (!baseFiles?.has?.(MAIN)) throw new InputError(`${MAIN} missing on the base side`);
  if (!headFiles?.has?.(MAIN)) throw new InputError(`${MAIN} missing on the head side`);
  const base = analyse(ts, baseFiles), head = analyse(ts, headFiles);
  const b = inventory(base), h = inventory(head);
  const errors = [];
  const fail = message => errors.push(message);
  for (const problem of h.problems) fail(problem);
  for (const module of head.duplicateModules) fail(`${module}: two split sources for one module (.ts and .tsx)`);

  // 0. Folder hygiene, syntax, JSX only in .tsx, pragmas, and comments in import blocks.
  for (const file of [...headFiles.keys()].filter(inSplitFolder).sort(compare)) {
    if (/\.tsx?$/.test(file) && !isSplitSource(file)) fail(`${file}: test or declaration file in the split folder`);
  }
  for (const [side, name] of [[base, "base"], [head, "head"]]) {
    for (const [file, sf] of side.sources) {
      for (const d of side.program.getSyntacticDiagnostics(sf)) {
        fail(`${name} ${file}:${lineOf(sf, d.start ?? 0)}: syntax error: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`);
      }
    }
  }
  for (const [file, sf] of head.sources) {
    if (file === MAIN) continue;
    if (file.endsWith(".ts")) {
      const asTsx = ts.createSourceFile("/jsx-probe.tsx", sf.text, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TSX);
      const jsx = node => ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node) || ts.forEachChild(node, jsx);
      if (jsx(asTsx)) fail(`${file}: JSX in a .ts file`);
    }
    const limit = lastImportEnd(ts, sf);
    if (limit >= 0 && commentsBefore(ts, sf, limit).length) fail(`${file}: comment before or between imports`);
    const first = sf.statements[0];
    const top = commentsBefore(ts, sf, first ? first.getStart(sf) : sf.text.length);
    if (top.some(c => /@ts-nocheck|@ts-check|@jsx|^\/\/\/\s*</.test(c))) fail(`${file}: pragma comment at the top of the file`);
  }
  {
    const mainBase = base.sources.get(MAIN), mainHead = head.sources.get(MAIN);
    const before = commentsBefore(ts, mainBase, lastImportEnd(ts, mainBase));
    const after = commentsBefore(ts, mainHead, lastImportEnd(ts, mainHead));
    if (JSON.stringify(before) !== JSON.stringify(after)) fail(`${MAIN}: comment before or between imports changed`);
  }

  // Tightening 3: MainWindow.tsx exports only through plain named lists and exported declarations.
  for (const st of head.sources.get(MAIN).statements) {
    const plainList = ts.isExportDeclaration(st) && !st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause);
    const defaultDeclaration = isDeclaration(ts, st) && hasModifier(ts, st, ts.SyntaxKind.DefaultKeyword);
    if ((ts.isExportDeclaration(st) && !plainList) || ts.isExportAssignment(st) || defaultDeclaration) {
      fail(`${MAIN}: export declaration other than a plain named list: ${firstLine(st.getText(head.sources.get(MAIN)))}`);
    }
  }
  for (const d of h.decls.values()) if (d.file !== MAIN && d.isDefault) fail(`${d.file}: default export in a split file (${d.key})`);

  // Files under a `types/` folder are erased at run time: only types, only type imports.
  for (const [file, sf] of head.sources) {
    if (file === MAIN || !/(^|\/)types\//.test(file.slice(SPLIT_DIR.length + 1))) continue;
    for (const st of sf.statements) {
      const clause = ts.isImportDeclaration(st) ? st.importClause : undefined;
      const named = clause?.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements : [];
      if (clause && !clause.isTypeOnly && !(named.length && !clause.name && named.every(el => el.isTypeOnly))) {
        fail(`${file}: value import from "${st.moduleSpecifier.text}" in a types file`);
      }
      if (isDeclaration(ts, st) && meaningsOf(ts, st).has("value")) fail(`${file}: value declaration in a types file`);
    }
  }

  // 1. Conservation: the same declarations, with the same text and the same comments.
  const moved = [];
  for (const [key, was] of b.decls) {
    const now = h.decls.get(key);
    if (!now) { fail(`deleted or renamed: ${key} (${was.file})`); continue; }
    if (was.text !== now.text) fail(`text changed: ${key} (${was.file} -> ${now.file})`);
    if (was.comments !== now.comments) fail(`comment changed or detached: ${key} (${was.file} -> ${now.file})`);
    if (was.file !== now.file) {
      if (was.file !== MAIN) fail(`moved out of a split file: ${key} (${was.file} -> ${now.file})`);
      moved.push({ key, from: was.file, to: now.file, lines: now.lines });
      const meta = node => {
        if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword &&
          !(ts.isPropertyAccessExpression(node.parent) && node.parent.name.text === "env")) return true;
        return ts.forEachChild(node, meta) ?? false;
      };
      if (meta(was.node)) fail(`moved declaration uses import.meta other than import.meta.env: ${key} (${was.file} -> ${now.file})`);
    }
    if (was.file === now.file && was.exported !== now.exported && was.file !== MAIN) fail(`export changed without a move: ${key}`);
  }
  for (const [key, now] of h.decls) if (!b.decls.has(key)) fail(`new declaration: ${key} (${now.file})`);

  // Homes: MainWindow stays; new split files are fed from MainWindow.tsx; existing ones are untouched.
  if (b.decls.get("value:MainWindow")?.file !== MAIN || h.decls.get("value:MainWindow")?.file !== MAIN) {
    fail(`value:MainWindow must stay in ${MAIN}`);
  }
  const baseSplit = [...base.sources.keys()].filter(file => file !== MAIN);
  for (const file of baseSplit) {
    if (headFiles.get(file) !== baseFiles.get(file)) fail(`${file}: existing split source changed`);
  }
  for (const file of head.sources.keys()) {
    if (file === MAIN || base.sources.has(file)) continue;
    if (!h.order.get(file).some(key => b.decls.get(key)?.file === MAIN)) fail(`${file}: new split source received no declaration from ${MAIN}`);
  }

  // 2. Order: every file keeps its declarations in their original relative order (TDZ, overloads).
  const baseRank = new Map([...b.decls.keys()].map((key, i) => [key, i]));
  for (const [file, keys] of h.order) {
    const ranks = keys.map(key => baseRank.get(key)).filter(rank => rank !== undefined);
    if (ranks.some((rank, i) => i && rank < ranks[i - 1])) fail(`${file}: declarations are not in their original order`);
  }
  // Names declared more than once (overloads, a type and a value) stay in one file.
  const homes = new Map();
  for (const d of h.decls.values()) for (const name of d.names) homes.set(name, new Set([...(homes.get(name) ?? []), d.file]));
  for (const [name, files] of [...homes].sort((x, y) => compare(x[0], y[0]))) {
    if (files.size > 1) fail(`"${name}" is declared in more than one file: ${[...files].sort(compare).join(", ")}`);
  }

  // 3. Bindings: every identifier use resolves to the same thing as before, use by use.
  for (const [key, was] of b.decls) {
    const now = h.decls.get(key);
    if (!now || was.text !== now.text) continue;
    const before = bindingSequence(base, b, was), after = bindingSequence(head, h, now);
    if (before.length !== after.length) { fail(`binding changed in ${key}: the identifiers no longer correspond`); continue; }
    const seen = new Set();
    for (let i = 0; i < before.length; i++) {
      if (before[i].binding === after[i].binding) continue;
      const message = `binding changed in ${key}: "${before[i].text}" was ${before[i].binding}, is ${after[i].binding}`;
      if (!seen.has(message)) { seen.add(message); fail(message); }
    }
  }

  // 4. Imports: MainWindow.tsx's older imports frozen, split imports after them, nothing new from
  // outside, every split import names an exported declaration, no way back to MainWindow.tsx, no cycle.
  const olderImports = side => (side === base ? b : h).importStatements.get(MAIN)?.filter(s => !inSplitTarget(s.target)) ?? [];
  {
    const was = olderImports(base).map(s => s.node.getText(base.sources.get(MAIN)));
    const now = olderImports(head).map(s => s.node.getText(head.sources.get(MAIN)));
    if (was.length !== now.length || was.some((text, i) => text !== now[i])) {
      const i = was.findIndex((text, j) => text !== now[j]);
      const at = i < 0 ? now.length : i;
      fail(`older imports of ${MAIN} changed: statement ${at + 1} was ${JSON.stringify(firstLine(was[at] ?? "(none)"))}, is ${JSON.stringify(firstLine(now[at] ?? "(none)"))}`);
    }
  }
  const mainTargets = (h.importStatements.get(MAIN) ?? []).map(s => s.target);
  if (mainTargets.some((target, i) => !inSplitTarget(target) && mainTargets.slice(0, i).some(inSplitTarget))) {
    fail(`${MAIN}: an import from the split folder comes before an older import (module evaluation order would change)`);
  }
  for (const [file, bindings] of h.imports) {
    const known = new Set([...(b.imports.get(MAIN) ?? []), ...(b.imports.get(file) ?? [])].map(x => `${x.local}=${x.target}#${x.imported}`));
    for (const x of bindings) {
      if (file !== MAIN && x.target === MAIN_MODULE) { fail(`${file} imports ${MAIN} ("${x.local}")`); continue; }
      if (inSplitTarget(x.target)) {
        const target = head.moduleToFile.get(x.target);
        if (!target) { fail(`${file}: import "${x.statement.specifier}" does not name a split source`); continue; }
        if (x.imported === "default" || x.imported === "*") { fail(`${file}: default or namespace import from ${target}`); continue; }
        const found = h.declsByFileName.get(`${target}\0${x.imported}`) ?? [];
        if (!found.length) fail(`${file}: imports "${x.imported}", which ${target} does not declare`);
        else if (!found.some(d => d.exported)) fail(`${file}: imports "${x.imported}", which ${target} does not export`);
      } else if (x.target !== MAIN_MODULE && !known.has(`${x.local}=${x.target}#${x.imported}`)) {
        fail(`${file}: new outside import ${x.local} from ${x.target}`);
      }
    }
  }
  const graph = new Map();
  for (const [file, bindings] of h.imports) {
    if (file === MAIN) continue;
    graph.set(file, [...new Set(bindings.map(x => head.moduleToFile.get(x.target)).filter(t => t && t !== MAIN))].sort(compare));
  }
  const state = new Map();
  const walk = (file, trail) => {
    if (state.get(file) === 2) return;
    if (state.get(file) === 1) { fail(`import cycle: ${[...trail.slice(trail.indexOf(file)), file].join(" -> ")}`); return; }
    state.set(file, 1);
    for (const next of graph.get(file) ?? []) walk(next, [...trail, file]);
    state.set(file, 2);
  };
  for (const file of [...graph.keys()].sort(compare)) walk(file, []);

  // 5. MainWindow.tsx exports the same names, in the same space, bound to the same declarations.
  const surfaceBefore = exportSurface(base, b), surfaceAfter = exportSurface(head, h, fail);
  for (const name of [...new Set([...surfaceBefore.keys(), ...surfaceAfter.keys()])].sort(compare)) {
    if (surfaceBefore.get(name) !== surfaceAfter.get(name)) {
      fail(`export surface of ${MAIN} changed: ${name}: ${surfaceBefore.get(name) ?? "absent"} -> ${surfaceAfter.get(name) ?? "absent"}`);
    }
  }
  // 6. Module state has one home and is never handed out as a binding.
  for (const d of h.decls.values()) if (d.mutable && d.exported) fail(`${d.file}: exported mutable binding ${d.names.join(", ")}`);

  // Orphaned older imports: a value use in base MainWindow.tsx and none in head (a report, not an error).
  const valueUsed = (side, inv) => {
    const used = new Set();
    for (const d of inv.decls.values()) {
      if (d.file !== MAIN) continue;
      for (const use of bindingSequence(side, inv, d)) {
        if (use.meaning === "value") for (const binding of use.imports) if (!binding.typeOnly) used.add(binding.statement);
      }
    }
    const byLocal = new Map(inv.imports.get(MAIN).map(x => [x.local, x]));
    for (const st of side.sources.get(MAIN).statements) {
      if (!ts.isExportDeclaration(st) || st.isTypeOnly || st.moduleSpecifier || !st.exportClause || !ts.isNamedExports(st.exportClause)) continue;
      for (const element of st.exportClause.elements) {
        const binding = element.isTypeOnly ? undefined : byLocal.get((element.propertyName ?? element.name).text);
        if (binding && !binding.typeOnly) used.add(binding.statement);
      }
    }
    return used;
  };
  const usedBefore = valueUsed(base, b), usedAfter = valueUsed(head, h);
  const headOlder = olderImports(head);
  const orphaned = [];
  for (const statement of olderImports(base)) {
    if (statement.typeOnly || !usedBefore.has(statement)) continue;
    const text = statement.node.getText(base.sources.get(MAIN));
    const now = headOlder.find(s => s.node.getText(head.sources.get(MAIN)) === text);
    if (!now || usedAfter.has(now)) continue;
    orphaned.push({ specifier: statement.specifier, line: lineOf(head.sources.get(MAIN), now.node.getStart(head.sources.get(MAIN))) });
  }

  const lines = text => text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  const summary = {
    moved: moved.length,
    movedLines: moved.reduce((n, m) => n + m.lines, 0),
    mainLinesBefore: lines(baseFiles.get(MAIN)),
    mainLinesAfter: lines(headFiles.get(MAIN)),
    declarations: b.decls.size,
    splitFiles: head.sources.size - 1,
    orphanedImports: orphaned.length,
    errors: errors.length
  };
  return { summary, errors, moved, orphaned };
}

// ---------------------------------------------------------------------------------------------
// Command line

const OPTIONS = { base: "value", head: "value", "base-root": "value", "head-root": "value", list: "flag", typescript: "value" };

function parseArguments(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new InputError(`unexpected argument "${arg}"`);
    const name = arg.slice(2);
    if (!Object.hasOwn(OPTIONS, name)) throw new InputError(`unknown option ${arg}`);
    if (Object.hasOwn(args, name)) throw new InputError(`option ${arg} given twice`);
    if (OPTIONS[name] === "flag") { args[name] = true; continue; }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--") || value === "") throw new InputError(`missing value for ${arg}`);
    args[name] = value;
    i++;
  }
  const refMode = args.base !== undefined || args.head !== undefined;
  const rootMode = args["base-root"] !== undefined || args["head-root"] !== undefined;
  if (refMode && rootMode) throw new InputError("--base/--head cannot be mixed with --base-root/--head-root");
  if (rootMode && (args["base-root"] === undefined || args["head-root"] === undefined)) throw new InputError("--base-root and --head-root go together");
  if (!rootMode && args.base === undefined) throw new InputError("--base <git-ref> or --base-root <dir> is required");
  return args;
}

function main(argv = process.argv.slice(2)) {
  let output;
  try {
    const args = parseArguments(argv);
    const ts = loadTypeScript(args.typescript);
    const baseFiles = args["base-root"] !== undefined ? readCorpus({ root: args["base-root"] }) : readCorpus({ ref: args.base });
    const headFiles = args["head-root"] !== undefined ? readCorpus({ root: args["head-root"] })
      : args.head !== undefined ? readCorpus({ ref: args.head }) : readCorpus({ workingTree: true });
    const result = verifyCorpora(baseFiles, headFiles, { typescript: ts });
    const out = [JSON.stringify(result.summary)];
    for (const o of result.orphaned) out.push(`ORPHANED\t${o.specifier}\t${o.line}`);
    if (args.list) for (const m of result.moved) out.push(`MOVED\t${m.key}\t${m.to}\t${m.lines}`);
    output = { stdout: out.join("\n") + "\n", stderr: result.errors.map(e => `FAIL ${e.replace(/\r?\n/g, " ")}\n`).join(""), code: result.errors.length ? 1 : 0 };
  } catch (error) {
    const reason = error?.name === "InputError" ? error.message : `internal error: ${error?.stack ?? error}`;
    output = { stdout: "", stderr: `USAGE ${String(reason).replace(/\r?\n/g, " ")}\n`, code: 2 };
  }
  if (output.stdout) process.stdout.write(output.stdout);
  if (output.stderr) process.stderr.write(output.stderr);
  process.exitCode = output.code;
  return output.code;
}

/** True when node was started on this file (through a symlink too: node runs the real path). */
function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) main();
