import type { Result, ToolHooks } from "@opencode/plugin/promise/tool";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { record, type Diagnostic } from "./client.ts";
import { diagnosticsReport, displayPath, selectedDiagnostics } from "./format.ts";
import { fileUri, projectFile, projectPath, within } from "./paths.ts";
import type { LspPool } from "./pool.ts";
import type { Settings } from "./settings.ts";

const MUTATING_TOOLS = new Set(["write", "edit", "patch", "apply_patch"]);
export type AfterToolEvent = Pick<ToolHooks["execute.after"], "tool" | "status" | "input"> & { result?: Result };

export function createAfterToolHook(pool: LspPool, root: string, settings: Settings) {
  return async (event: AfterToolEvent) => {
    if (event.status !== "completed" || !event.result) return;
    try {
      if (event.tool === "read") {
        const path = record(event.input)?.path;
        const file = typeof path === "string" && projectPath(root, path);
        if (file && pool.serversFor(file).length) {
          void projectFile(root, file).then(async (inside) => {
            if (inside) await pool.sync(file);
          }).catch(() => undefined);
        }
        return;
      }
      const outer = event.tool === "execute";
      if (!outer && !MUTATING_TOOLS.has(event.tool)) return;
      const { changed, deleted } = touchedFiles(event, root);
      await Promise.all(deleted.map((file) => pool.close(file)));
      if (!settings.diagnostics) return;
      const checkable = await Promise.all(changed.map((file) =>
        pool.serversFor(file).length > 0 && projectFile(root, file)));
      const files = changed.filter((_, index) => checkable[index]);
      if (!files.length) return;
      const { results, others } = await pool.batch(files, outer ? "reconcile" : "sync");
      const eligible: string[] = [];
      for (const [uri, reports] of others) {
        if (eligible.length >= settings.maxOtherFiles) break;
        if (!selectedDiagnostics(pool.currentOthers(uri, reports), settings.severities).length) continue;
        if (await projectFile(root, fileURLToPath(uri))) eligible.push(uri);
      }

      // No awaits after this point: another file's check may have superseded any earlier report.
      const sections: string[] = [];
      const shown: Record<string, Diagnostic[]> = Object.create(null);
      const input = record(event.input)?.path;
      const limit = settings.maxErrorsPerFile;
      const targets: { file: string; selected: Diagnostic[]; single: boolean }[] = [];
      let targetErrors = false;
      for (const [index, file] of files.entries()) {
        if (!results[index]) continue;
        const reports = pool.reports(file);
        const selected = selectedDiagnostics(reports.flat(), settings.severities);
        if (!selected.length) continue;
        const path = displayPath(file, root);
        targets.push({ file, selected, single: reports.length === 1 });
        shown[file] = shown[path] = selected.slice(0, limit);
        targetErrors ||= shown[file].some(isError);
        if (typeof input === "string" && projectPath(root, input) === file) shown[input] = shown[file];
      }
      if (targets.length) {
        const multi = targets.length > 1;
        const where = multi ? "these files" : event.tool === "edit" || event.tool === "write"
          ? "this file" : displayPath(targets[0]!.file, root);
        const header = targetErrors ? `LSP errors detected in ${where}, please fix:` : `LSP diagnostics in ${where}:`;
        const blocks = targets.map(({ file, selected, single }) =>
          diagnosticsReport(multi ? relative(root, file) : file, selected, limit, single));
        sections.push(`${header}\n${multi ? `Root: ${root}\n` : ""}${blocks.join("\n")}`);
      }

      const elsewhere: string[] = [];
      let errors = false;
      for (const uri of eligible) {
        const reports = others.get(uri)!;
        const selected = selectedDiagnostics(pool.currentOthers(uri, reports), settings.severities);
        if (!selected.length) continue;
        errors ||= selected.slice(0, limit).some(isError);
        elsewhere.push(diagnosticsReport(fileURLToPath(uri), selected, limit, reports.size === 1));
      }
      if (elsewhere.length) {
        sections.push(`LSP ${errors ? "errors detected" : "diagnostics"} in other files:\n${elsewhere.join("\n")}`);
      }
      if (!sections.length) return;
      // Code Mode consumes output verbatim (including patch's {}); only enrich the model-facing content.
      const { output, metadata, content } = event.result;
      const text = sections.join("\n\n");
      const original = typeof content === "string" ? content : typeof output === "string" ? output : "";
      event.result = {
        ...event.result,
        metadata: { ...metadata, diagnostics: { ...record(metadata?.diagnostics), ...shown } },
        content: Array.isArray(content) ? [...content, { type: "text", text }] : [original, text].filter(Boolean).join("\n\n"),
      };
    } catch (error) {
      if (settings.debug) console.error(`[lsp] ${event.tool}: ${error}`);
    }
  };
}

function isError(diagnostic: Diagnostic) {
  return (diagnostic.severity ?? 1) === 1;
}

/** The last status for a path wins, including delete followed by recreation. */
export function touchedFiles(event: Pick<AfterToolEvent, "input" | "result">, root: string) {
  const states = new Map<string, { file: string; deleted: boolean }>();
  function add(value: unknown, deleted = false) {
    if (typeof value !== "string" || !value) return;
    const file = projectPath(root, value);
    if (!file || !within(root, file)) return;
    states.set(fileUri(file), { file, deleted });
  }
  const input = record(event.input);
  const output = record(event.result?.output);
  const files = event.result?.metadata?.files ?? output?.files;
  if (Array.isArray(files) && files.length) {
    for (const item of files) add(item?.file, item?.status === "deleted");
  } else {
    add(input?.path);
    add(output?.target);
    if (Array.isArray(output?.applied)) {
      for (const item of output.applied) add(item?.target, item?.type === "delete");
    }
  }
  // Diffs omit move origins. A later add or move back can recreate an origin.
  if (typeof input?.patchText === "string") {
    const moved = new Set<string>();
    const headers = /^\*\*\* (?:Update File: (.+?)\r?\n\*\*\* Move to|Add File): (.+?)\r?$/gm;
    for (const [, source, target] of input.patchText.matchAll(headers)) {
      const from = source && projectPath(root, source.trim());
      const to = target && projectPath(root, target.trim());
      if (from) moved.add(from);
      if (to) moved.delete(to);
    }
    for (const file of moved) add(file, true);
  }
  const changed: string[] = [];
  const deleted: string[] = [];
  for (const state of states.values()) (state.deleted ? deleted : changed).push(state.file);
  return { changed, deleted };
}
