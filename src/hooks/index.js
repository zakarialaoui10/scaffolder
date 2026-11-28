import { execSync } from "node:child_process";
import pc from "picocolors";

/*
 * LIFECYCLE (in order)
 *
 *   afterPrompt      config resolved; may return a modified config (also runs in --dry-run)
 *   beforeCreate     target dir not touched yet
 *   beforeCopy       right before template layers are written
 *   transformFile    sync, once per text file while copying: ({ path, content, data }) => string | void
 *   afterCopy        files written, package.json name updated
 *   beforeGit / afterGit
 *   beforeInstall / afterInstall
 *   afterCreate      last step, before "Next steps" is printed
 *   onError          any failure (ctx.error, ctx.createdNewDir)
 *   onCancel         user pressed Ctrl-C at a prompt
 *
 * A hook is a function, an array of functions, or { fn, optional?, runInDryRun? } objects.
 * Global hooks run first, then the selected preset's `hooks`.
 * Every hook receives one context object (also passed as the 2nd argument, and the config fields are
 * spread on it, so legacy `beforeCreate(config)` / `afterCreate(config, { targetDir })` still work):
 *
 *   { config, targetDir, packageName, data, pm, dryRun, createdNewDir, preset, utils, log, run, error? }
 *
 * `data` is shared and mutable: add keys in beforeCreate/beforeCopy to use them in `.tpl` files.
 */

export const HOOK_NAMES = [
  "afterPrompt",
  "beforeCreate",
  "beforeCopy",
  "transformFile",
  "afterCopy",
  "beforeGit",
  "afterGit",
  "beforeInstall",
  "afterInstall",
  "afterCreate",
  "onError",
  "onCancel",
];

export const log = {
  info: (msg) => console.log(`${pc.cyan("•")} ${msg}`),
  success: (msg) => console.log(`${pc.green("✓")} ${msg}`),
  warn: (msg) => console.log(`${pc.yellow("!")} ${msg}`),
  error: (msg) => console.error(`${pc.red("✖")} ${msg}`),
  dim: (msg) => console.log(pc.dim(msg)),
};

/** Shell helper for hooks. Runs in the target directory; only logs in dry-run. */
export function makeRunner({ cwd, dryRun = false }) {
  return (command, { stdio = "inherit", cwd: dir = cwd } = {}) => {
    if (dryRun) {
      log.dim(`[dry-run] ${command}`);
      return "";
    }
    return execSync(command, { cwd: dir, stdio });
  };
}

/** Build the context object: config fields spread on top level (legacy hooks) plus `config`. */
export function buildContext(config = {}, extras = {}) {
  return { ...config, ...extras, config };
}

function normalize(value) {
  return []
    .concat(value ?? [])
    .map((h) => (typeof h === "function" ? { fn: h } : h))
    .filter((h) => h && typeof h.fn === "function");
}

export function collectHooks(name, sources = []) {
  return sources.flatMap((source) => normalize(source?.[name]));
}

/** Throw early on typos such as `afterInstal`. */
export function validateHooks(hooks = {}, label = "hooks") {
  const unknown = Object.keys(hooks || {}).filter((key) => !HOOK_NAMES.includes(key));
  if (unknown.length) {
    throw new Error(`Unknown ${label}: ${unknown.join(", ")}. Valid hooks: ${HOOK_NAMES.join(", ")}.`);
  }
}

/**
 * Run every hook registered under `name`, in order.
 *  - Skipped in dry-run unless the hook sets runInDryRun (afterPrompt always runs).
 *  - A throwing hook aborts the run, unless it is marked `optional` (warn and continue).
 *    Failures inside onError / onCancel are always swallowed so the original error surfaces.
 *  - afterPrompt hooks may return a new config object; it replaces ctx.config for later hooks.
 * Returns the (possibly updated) context.
 */
export async function runHook(name, ctx, sources, { dryRun = false } = {}) {
  let current = ctx;

  for (const { fn, optional, runInDryRun } of collectHooks(name, sources)) {
    if (dryRun && name !== "afterPrompt" && !runInDryRun) continue;
    try {
      const result = await fn(current, current);
      if (name === "afterPrompt" && result && typeof result === "object") {
        current = { ...current, ...result, config: result };
      }
    } catch (error) {
      if (optional || name === "onError" || name === "onCancel") {
        log.warn(`Hook "${name}" failed: ${error?.message ?? error}`);
        continue;
      }
      throw error;
    }
  }

  return current;
}

/** Combine every `transformFile` hook into one sync function for copyDirectory. */
export function buildTransform(sources, baseCtx) {
  const hooks = collectHooks("transformFile", sources);
  if (hooks.length === 0) return undefined;

  return (relPath, content) => {
    let current = content;
    for (const { fn } of hooks) {
      const out = fn({ ...baseCtx, path: relPath.split("\\").join("/"), content: current });
      if (typeof out === "string") current = out;
    }
    return current;
  };
}

// Make sure a failure triggers onError/onCancel once, even if it bubbles through several layers.
const handled = new WeakSet();

export async function runFailureHooks(error, ctx, sources, options) {
  if (error && typeof error === "object") {
    if (handled.has(error)) return;
    handled.add(error);
  }
  const name = error?.name === "ExitPromptError" ? "onCancel" : "onError";
  await runHook(name, { ...ctx, error }, sources, options);
}