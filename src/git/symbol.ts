import { parse, type ParserPlugin } from "@babel/parser";
import type { Node } from "@babel/types";
import { UserError } from "../model.js";

export interface SymbolRange {
  start: number;
  end: number;
  kind: string;
}

const JS = /\.(?:[cm]?[jt]sx?)$/;

/** Where `symbol` is defined in `text`: functions, classes, methods and variables holding functions. */
export function findSymbol(path: string, text: string, symbol: string): SymbolRange {
  const found = JS.test(path) ? findJs(path, text, symbol) : findByPattern(text, symbol);
  if (!found) throw new UserError(`No definition of "${symbol}" in ${path}. Check the name (it's case-sensitive), or ask about a line range instead.`);
  return found;
}

function findJs(path: string, text: string, symbol: string): SymbolRange | undefined {
  const plugins: ParserPlugin[] = /\.[cm]?tsx?$/.test(path) ? (path.endsWith("x") ? ["typescript", "jsx"] : ["typescript"]) : ["jsx"];
  let ast;
  try {
    ast = parse(text, { sourceType: "unambiguous", plugins, errorRecovery: true, allowReturnOutsideFunction: true });
  } catch {
    return findByPattern(text, symbol);
  }
  let best: SymbolRange | undefined;
  const consider = (name: string | undefined, node: Node, kind: string) => {
    if (name !== symbol || !node.loc) return;
    const r = { start: node.loc.start.line, end: node.loc.end.line, kind };
    // Prefer the first (outermost) definition.
    if (!best) best = r;
  };
  const stack: Node[] = [ast.program];
  while (stack.length > 0) {
    const node = stack.pop() as Node;
    switch (node.type) {
      case "FunctionDeclaration":
      case "ClassDeclaration":
      case "TSInterfaceDeclaration":
      case "TSTypeAliasDeclaration":
      case "TSEnumDeclaration":
        consider(node.id?.name, node, node.type.replace(/Declaration$/, "").replace(/^TS/, "").toLowerCase());
        break;
      case "ClassMethod":
      case "ClassPrivateMethod":
      case "ObjectMethod":
      case "TSDeclareMethod":
        if (node.key.type === "Identifier" || node.key.type === "PrivateName") consider(node.key.type === "Identifier" ? node.key.name : node.key.id.name, node, "method");
        break;
      case "ClassProperty":
      case "ObjectProperty":
        if (node.key.type === "Identifier") consider(node.key.name, node, "property");
        break;
      case "VariableDeclarator":
        if (node.id.type === "Identifier") consider(node.id.name, node, "variable");
        break;
      default:
        break;
    }
    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "leadingComments" || key === "trailingComments" || key === "extra") continue;
      const value = (node as unknown as Record<string, unknown>)[key];
      const children = Array.isArray(value) ? value : [value];
      for (let i = children.length - 1; i >= 0; i--) {
        const c = children[i];
        if (c && typeof c === "object" && typeof (c as { type?: unknown }).type === "string") stack.push(c as Node);
      }
    }
  }
  return best;
}

/**
 * Other languages: the first line that defines the symbol (def, func, fn, class, struct, …), extended over the
 * lines indented deeper than it, or up to the closing brace at the same indentation.
 * ponytail: a heuristic; a tree-sitter grammar per language is the upgrade path.
 */
function findByPattern(text: string, symbol: string): SymbolRange | undefined {
  const lines = text.split("\n");
  const esc = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const def = new RegExp(`^(\\s*)(?:(?:export|public|private|protected|static|async|pub|override|final|abstract)\\s+)*(?:def|func|fn|function|class|struct|interface|enum|trait|type|module|sub|impl)\\s+${esc}\\b`);
  for (let i = 0; i < lines.length; i++) {
    const m = def.exec(lines[i] as string);
    if (!m) continue;
    const indent = (m[1] ?? "").length;
    let end = i;
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j] as string;
      if (line.trim() === "") continue;
      const lead = (/^\s*/.exec(line)?.[0] ?? "").length;
      if (lead > indent) end = j;
      else {
        if (/^\s*[}\])]|^\s*end\b/.test(line) && lead === indent) end = j;
        break;
      }
    }
    return { start: i + 1, end: end + 1, kind: "definition" };
  }
  return undefined;
}
