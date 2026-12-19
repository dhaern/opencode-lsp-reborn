import type { Plugin } from "@opencode/plugin";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { record, requestWithRetry, successful } from "./client.ts";
import {
  displayPath, formatCall, formatCallItem, formatDocumentSymbols, formatHover,
  formatLocations, formatWorkspaceSymbols,
} from "./format.ts";
import { canonicalUri, fileUri, projectFile, resolveProjectFile } from "./paths.ts";
import type { LspPool } from "./pool.ts";
import type { Settings } from "./settings.ts";

export const LSP_NAMESPACE = {
  name: "lsp",
  description: "Language-server navigation: definitions, references, hover, symbols, implementations, calls.",
} as const;

const path = z.string().min(1).describe("Absolute or project-relative path.");
const positionInput = z.object({
  path,
  line: z.number().int().min(1).describe("1-based line, as in editors."),
  character: z.number().int().min(1).describe("1-based UTF-16 character offset."),
});
const symbolsInput = z.object({
  path,
  scope: z.enum(["document", "workspace"]).default("document").describe("'document' (default) or 'workspace'."),
  query: z.string().optional().describe("Workspace filter; empty lists all."),
});
const callsInput = positionInput.extend({
  direction: z.enum(["prepare", "incoming", "outgoing"]).default("incoming").describe("prepare, incoming or outgoing."),
});

function at(uri: string, { line, character }: z.infer<typeof positionInput>) {
  return { textDocument: { uri }, position: { line: line - 1, character: character - 1 } };
}

const options = { namespace: "lsp", permission: "lsp" };
const pinned = { ...options, codemode: { pinned: true } };

export function lspTools(pool: LspPool, root: string, settings: Settings) {
  async function navigate(
    operation: string, path: string, run: (file: string, uri: string) => Promise<string[]>,
  ) {
    try {
      const file = await resolveProjectFile(root, path);
      const lines = await run(file, fileUri(file));
      return {
        content: lines.length ? lines.join("\n") : `No results found for ${operation}`,
        metadata: { operation, path: displayPath(file, root) },
      };
    } catch (error) {
      return {
        content: `LSP error: ${error instanceof Error ? error.message : String(error)}`,
        metadata: { operation, error: true },
      };
    }
  }

  function positional(
    name: "definition" | "references" | "hover" | "implementations", operation: string, description: string,
  ) {
    const method = name === "implementations" ? "implementation" : name;
    return {
      name, description, input: positionInput,
      options: name === "implementations" ? options : pinned,
      execute(input: z.infer<typeof positionInput>, { signal }: ToolContext) {
        return navigate(operation, input.path, async (file, uri) => {
          const params = name === "references"
            ? { ...at(uri, input), context: { includeDeclaration: true } }
            : at(uri, input);
          const results = await pool.request(file, `${method}Provider`,
            (client) => requestWithRetry(client, `textDocument/${method}`, params, signal), signal);
          if (name !== "hover") return formatLocations(results, root);
          const text = formatHover(results);
          return text ? [text] : [];
        });
      },
    };
  }

  const symbols = {
    name: "symbols",
    description: "List symbols in a document, or project-wide matching a query.",
    input: symbolsInput,
    options: pinned,
    execute(input: z.infer<typeof symbolsInput>, { signal }: ToolContext) {
      const workspace = input.scope === "workspace";
      const operation = workspace ? "workspaceSymbol" : "documentSymbol";
      return navigate(operation, input.path, async (file, uri) => {
        const method = workspace ? "workspace/symbol" : "textDocument/documentSymbol";
        const params = workspace ? { query: input.query ?? "" } : { textDocument: { uri } };
        const results = await pool.request(file, `${operation}Provider`,
          (client) => requestWithRetry(client, method, params, signal), signal);
        return workspace
          ? formatWorkspaceSymbols(results, root, settings.maxWorkspaceSymbols)
          : formatDocumentSymbols(results, root);
      });
    },
  };

  const calls = {
    name: "calls",
    description: "Call hierarchy at a position: the callable, its callers or its callees.",
    input: callsInput,
    options,
    execute(input: z.infer<typeof callsInput>, { signal }: ToolContext) {
      return navigate("callHierarchy", input.path, async (file, uri) => {
        const lines = await pool.request(file, "callHierarchyProvider", async (client) => {
          const items = await requestWithRetry(client, "textDocument/prepareCallHierarchy", at(uri, input), signal);
          if (!Array.isArray(items)) return [];
          if (input.direction === "prepare") return items.flatMap((item) => formatCallItem(item, root) ?? []);
          const method = `callHierarchy/${input.direction}Calls`;
          const results = await successful(items.map(async (item) => {
            const caller = record(item)?.uri;
            const from = typeof caller === "string" && canonicalUri(caller);
            if (!from || !await projectFile(root, fileURLToPath(from))) return [];
            const result = await requestWithRetry(client, method, { item }, signal);
            return Array.isArray(result)
              ? result.flatMap((call) => formatCall(call, input.direction === "incoming", from, root) ?? [])
              : [];
          }), signal);
          return results.flat();
        }, signal);
        return lines.map(String);
      });
    },
  };

  return [
    positional("definition", "goToDefinition", "Find where a symbol is defined, using the language server."),
    positional("references", "findReferences", "Find all references to a symbol, including its declaration."),
    positional("hover", "hover", "Get hover information (documentation, type) for a symbol."),
    symbols,
    positional("implementations", "goToImplementation", "Find implementations of an interface or abstract method."),
    calls,
  ] as const;
}

export function registerTools(ctx: Plugin.Context, get: () => ReturnType<typeof lspTools> | undefined) {
  return ctx.tool.transform((editor) => {
    const tools = get();
    if (!tools) return;
    editor.namespace(LSP_NAMESPACE);
    // Preserve each schema's input type across the SDK's generic add().
    const [definition, references, hover, symbols, implementations, calls] = tools;
    editor.add(definition);
    editor.add(references);
    editor.add(hover);
    editor.add(symbols);
    editor.add(implementations);
    editor.add(calls);
  });
}
