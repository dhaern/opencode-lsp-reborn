import type { Plugin } from "@opencode/plugin/tui";
import {
  BoxRenderable, DiffRenderable, RGBA, ScrollBoxRenderable, TextRenderable, type Renderable, type TextNodeRenderable,
} from "@opentui/core";
import { createMemo, onCleanup } from "solid-js";

const tools = new Set(["patch", "apply_patch", "execute"]);
const created = "# Created";
const patched = "← Patched";
const boundary = /^(?:session-part:)?(msg_[^:]+)(?::|$)/;
const hunk = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m;
type Message = ReturnType<Plugin.Context["data"]["session"]["message"]["list"]>[number];
type FileMatch = { part: string; label: string; lines: string[] };
type Transcript = { scroll: ScrollBoxRenderable; scope: Renderable };

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function errors(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((value: unknown) => {
    const item = record(value);
    const start = record(record(item?.range)?.start);
    const { line, character } = start ?? {};
    return (item?.severity ?? 1) === 1 && typeof item?.message === "string" && item.message &&
      typeof line === "number" && Number.isFinite(line) && typeof character === "number" && Number.isFinite(character)
      ? [`Error [${line + 1}:${character + 1}] ${item.message}`] : [];
  });
}

function indexFiles(messages: Message[], windows: boolean) {
  const files = new Map<string, FileMatch[]>();
  const ids = new Set<string>();
  const errorParts = new Set<string>();
  for (const message of messages) {
    ids.add(message.id);
    if (message.type !== "assistant") continue;
    for (const part of message.content) {
      if (part.type !== "tool" || !tools.has(part.name) || part.state.status === "streaming") continue;
      const metadata = part.state.metadata;
      if (!Array.isArray(metadata?.files)) continue;
      const diagnostics = part.state.status === "completed" ? record(metadata.diagnostics) : undefined;
      const paths = new Set<string>();
      // Tools without diagnostics still count when resolving an anonymous block.
      for (const value of metadata.files.toReversed()) {
        const file = record(value);
        if (!file) continue;
        const path = typeof file.file === "string" ? file.file : file.relativePath;
        if (typeof path !== "string" || !path) continue;
        const nativePath = windows ? path.replaceAll("/", "\\") : path;
        // Even a last change without a diff supersedes the earlier changes.
        const last = !paths.has(nativePath);
        paths.add(nativePath);
        if (typeof file.patch !== "string" || !file.patch.includes("@@")) continue;
        const type = part.name !== "execute" && typeof file.type === "string" ? file.type :
          file.status === "added" ? "add" : file.status === "modified" ? "update" : file.status === "deleted" ? "delete" : undefined;
        if (!type || type === "delete") continue;
        const lines = last ? errors(diagnostics?.[path] ?? diagnostics?.[nativePath]) : [];
        const match = { part: `session-part:${message.id}:${part.id}`, label: type === "add" ? created : patched, lines };
        if (lines.length) errorParts.add(match.part);
        const matches = files.get(file.patch);
        if (matches) matches.push(match);
        else files.set(file.patch, [match]);
      }
    }
  }
  return { files, ids, errorParts };
}

function sessionRows(scroll: ScrollBoxRenderable, ids: ReadonlySet<string>) {
  if (scroll.isDestroyed || !scroll.visible || !scroll.parent?.visible) return;
  const rows = scroll.getChildren();
  let anchored = false;
  // The composer has its own scrollbox, but no message boundaries.
  const belongs = rows.every(({ id }) => {
    const messageID = typeof id === "string" && boundary.exec(id)?.[1];
    if (!messageID) return true;
    anchored = true;
    return ids.has(messageID);
  });
  if (anchored && belongs) return rows;
}

function transcriptRows(anchor: BoxRenderable, ids: ReadonlySet<string>, cached?: Transcript) {
  if (cached && cached.scroll.parent?.parent === cached.scope) {
    for (let node = anchor.parent; node; node = node.parent) {
      if (node !== cached.scope) continue;
      const rows = sessionRows(cached.scroll, ids);
      if (rows) return { rows, transcript: cached };
      break;
    }
  }
  for (let branch: Renderable = anchor, scope = branch.parent; scope; branch = scope, scope = scope.parent) {
    const scrolls = scope.getChildren()
      .filter((child) => child !== branch && child instanceof BoxRenderable)
      .flatMap((child) => child.getChildren().filter((node): node is ScrollBoxRenderable => node instanceof ScrollBoxRenderable));
    let found: { rows: Renderable[]; transcript: Transcript } | undefined;
    for (const scroll of scrolls) {
      const rows = sessionRows(scroll, ids);
      if (!rows) continue;
      if (found) return;
      found = { rows, transcript: { scroll, scope } };
    }
    if (found) return found;
  }
}

function textContent(node: TextNodeRenderable): string {
  const first = node.children[0];
  if (node.children.length === 1 && first !== undefined) return typeof first === "string" ? first : textContent(first);
  return node.children.map((child) => typeof child === "string" ? child : textContent(child)).join("");
}

function* blocks(node: Renderable, titles: WeakMap<BoxRenderable, TextRenderable>):
  Generator<{ block: BoxRenderable; label: string; diffs: string[] }> {
  if (!(node instanceof BoxRenderable) || node instanceof ScrollBoxRenderable || node.isDestroyed || !node.visible) return;
  const children = node.getChildren();
  if (Array.isArray(node.border) && node.border.length === 1 && node.border[0] === "left") {
    const [header, body] = children;
    if (header instanceof BoxRenderable && body instanceof BoxRenderable) {
      let title = titles.get(header);
      if (title?.parent !== header) {
        const first = header.getChildren()[0];
        title = first instanceof TextRenderable ? first : undefined;
        if (title) titles.set(header, title);
      }
      const label = title && textContent(title.textNode);
      if (label === created || label === patched) {
        const diffs = body.getChildren()
          .filter((child): child is DiffRenderable => child instanceof DiffRenderable)
          .map((child) => child.diff);
        if (diffs.length) yield { block: node, label, diffs };
        return;
      }
    }
  }
  for (const child of children) yield* blocks(child, titles);
}

function fullPatch(diffs: string[]) {
  const first = diffs[0];
  if (first === undefined || diffs.length === 1) return first;
  // PatchDiff repeats the file header in every rendered hunk.
  const start = first.search(hunk);
  if (start < 0) return;
  const prefix = first.slice(0, start);
  const rest = diffs.slice(1);
  if (rest.some((diff) => !diff.startsWith(prefix) || diff.search(hunk) !== start)) return;
  return first + rest.map((diff) => diff.slice(start)).join("");
}

const same = (a: string[], b: string[]) => a.length === b.length && a.every((item, i) => item === b[i]);

export default {
  id: "opencode-lsp-reborn",
  setup(ctx) {
    const { renderer } = ctx;
    return ctx.ui.slot({
      after: "session.composer.top",
      render(input) {
        if (!input.sessionID) return;
        const anchor = new BoxRenderable(renderer, { visible: false, height: 0, flexShrink: 0 });
        const data = createMemo(() => {
          const directory = ctx.data.session.get(input.sessionID)?.location.directory ?? "";
          return indexFiles(ctx.data.session.message.list(input.sessionID), /^(?:[A-Za-z]:[\\/]|\\\\)/.test(directory));
        });
        const patches = new WeakMap<BoxRenderable, { diffs: string[]; value: string | undefined }>();
        const titles = new WeakMap<BoxRenderable, TextRenderable>();
        const shown = new Map<BoxRenderable, { box: BoxRenderable; lines: string[]; texts: TextRenderable[] }>();
        let transcript: Transcript | undefined;

        const frame = async () => {
          const { files, ids, errorParts } = data();
          if (!errorParts.size && !shown.size) return;
          const color = ctx.theme?.text?.feedback?.error?.base;
          const found = errorParts.size && !anchor.isDestroyed ? transcriptRows(anchor, ids, transcript) : undefined;
          transcript = found?.transcript;
          const seen = new Set<BoxRenderable>();
          if (color instanceof RGBA && found) {
            for (const row of found.rows) {
              // A bare message ID may name a group spanning more than one message.
              const id = row.id;
              const part = typeof id === "string" && id.startsWith("session-part:") ? id : undefined;
              if (part && !errorParts.has(part)) continue;
              for (const { block, label, diffs } of blocks(row, titles)) {
                let patch = patches.get(block);
                if (!patch || !same(patch.diffs, diffs)) {
                  patch = { diffs, value: fullPatch(diffs) };
                  patches.set(block, patch);
                }
                const matches = patch.value && files.get(patch.value)?.filter((file) =>
                  file.label === label && (!part || file.part === part));
                const lines = matches && matches.length === 1 ? matches[0]?.lines : undefined;
                if (!lines?.length) continue;
                seen.add(block);
                const previous = shown.get(block);
                if (previous?.box.parent === block && same(previous.lines, lines)) {
                  for (const text of previous.texts) if (!text.fg.equals(color)) text.fg = color;
                  continue;
                }
                if (previous && !previous.box.isDestroyed) previous.box.destroyRecursively();
                const box = new BoxRenderable(renderer, {});
                const texts = lines.map((content) => new TextRenderable(renderer, { content, fg: color }));
                for (const text of texts) box.add(text);
                block.add(box, 2);
                shown.set(block, { box, lines, texts });
              }
            }
          }
          for (const [block, { box }] of shown) {
            if (seen.has(block)) continue;
            if (!box.isDestroyed) box.destroyRecursively();
            shown.delete(block);
          }
        };
        renderer.setFrameCallback(frame);
        onCleanup(() => {
          renderer.removeFrameCallback(frame);
          for (const { box } of shown.values()) if (!box.isDestroyed) box.destroyRecursively();
          shown.clear();
        });
        return anchor;
      },
    });
  },
} satisfies Plugin.Definition;
