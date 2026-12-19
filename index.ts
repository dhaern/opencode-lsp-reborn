import type { Plugin } from "@opencode/plugin";
import { isDeepStrictEqual } from "node:util";
import { createAfterToolHook } from "./src/hook.ts";
import { normalizeDrive } from "./src/paths.ts";
import { LspPool } from "./src/pool.ts";
import { resolveSettings, type Settings } from "./src/settings.ts";
import { lspTools, registerTools } from "./src/tools.ts";

export default {
  id: "opencode-lsp-reborn",
  async setup(ctx) {
    const root = normalizeDrive(String(ctx.location.directory));
    const read = () => resolveSettings(root, ctx.options, process.env, {
      projectID: ctx.location.project.id, channel: ctx.app.channel,
    });
    function create(settings: Settings) {
      if (settings.debug) console.error(`[lsp] servers: ${settings.servers.map(({ id }) => id).join(", ") || "none"}`);
      if (!settings.servers.length) return;
      const pool = new LspPool(settings, root);
      return { pool, tools: lspTools(pool, root, settings), after: createAfterToolHook(pool, root, settings) };
    }

    let settings = read();
    let current = create(settings);
    const tools = await registerTools(ctx, () => current?.tools);
    const hook = await ctx.tool.hook("execute.after", (event) => current?.after(event));
    const controller = new AbortController();
    const { signal } = controller;
    const listen = async () => {
      for await (const _ of ctx.event.subscribe({ types: ["config.updated"], signal })) {
        if (signal.aborted) break;
        try {
          const next = read();
          if (isDeepStrictEqual(settings, next)) continue;
          await current?.pool.shutdown();
          if (signal.aborted) break;
          current = create(next);
          settings = next;
          await ctx.tool.reload();
        } catch (error) {
          console.error(`[lsp] config reload failed: ${error}`);
        }
      }
    };
    const subscription = listen().catch((error) => {
      if (!signal.aborted) console.error(`[lsp] config subscription failed: ${error}`);
    });

    return async () => {
      controller.abort();
      await Promise.allSettled([subscription, hook.dispose(), tools.dispose(), current?.pool.shutdown()]);
    };
  },
} satisfies Plugin.Plugin;
