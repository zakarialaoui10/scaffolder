import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, execFileSync } from "node:child_process";
import inquirer from "inquirer";
import pc from "picocolors";

export const SUPPORTED_PACKAGE_MANAGERS = ["npm", "pnpm", "yarn", "bun"];

// Used to decide whether a directory counts as "empty".
export const DEFAULT_IGNORE_PATTERNS = [
  "node_modules",
  ".git",
  "dist",
  "build",
  ".DS_Store",
  "coverage",
  ".next",
  ".turbo",
];

// Used while copying templates. Intentionally narrower than the list above:
// a template may legitimately ship a `build/` or `dist/` folder (Gradle, Make, docs...).
export const DEFAULT_COPY_IGNORE = ["node_modules", ".git", ".DS_Store"];

// Files ending in this suffix are rendered with {{variables}} and the suffix is stripped.
export const TEMPLATE_SUFFIX = ".tpl";

// npm strips `.gitignore` from published packages, so templates ship `_gitignore` instead.
export const DEFAULT_RENAMES = {
  _gitignore: ".gitignore",
  _npmrc: ".npmrc",
  _env: ".env",
};

// PACKAGE MANAGER

export function detectPackageManager() {
  const name = (process.env.npm_config_user_agent || "").split("/")[0];
  return SUPPORTED_PACKAGE_MANAGERS.includes(name) ? name : "npm";
}

export function getRunCommand(pkgManager, script = "dev") {
  return pkgManager === "npm" || pkgManager === "bun"
    ? `${pkgManager} run ${script}`
    : `${pkgManager} ${script}`;
}

export function detectRunScript(targetDir, candidates = ["dev", "start"]) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(targetDir, "package.json"), "utf-8"));
    return candidates.find((script) => pkg.scripts?.[script]);
  } catch {
    return undefined;
  }
}

/** Returns true if dependencies were installed, false if there was nothing to install. */
export function installDependencies(targetDir, pkgManager = detectPackageManager()) {
  if (!SUPPORTED_PACKAGE_MANAGERS.includes(pkgManager)) {
    throw new Error(
      `Unsupported package manager "${pkgManager}". Use one of: ${SUPPORTED_PACKAGE_MANAGERS.join(", ")}.`
    );
  }
  // Templates are not necessarily Node projects.
  if (!fs.existsSync(path.join(targetDir, "package.json"))) return false;

  console.log(`\n${pc.dim(`Installing dependencies with ${pkgManager}...`)}\n`);
  const installCmd = pkgManager === "yarn" ? "yarn" : `${pkgManager} install`;
  execSync(installCmd, { cwd: targetDir, stdio: "inherit" });
  return true;
}

// GIT

export function initGitRepository(targetDir) {
  if (fs.existsSync(path.join(targetDir, ".git"))) return false;

  console.log(`\n${pc.dim("Initializing Git repository...")}`);
  try {
    execSync("git init", { cwd: targetDir, stdio: "ignore" });
    console.log(`${pc.green("✓")} Git repository initialized!`);
    return true;
  } catch {
    console.log(`${pc.yellow("!")} Could not initialize Git repository.`);
    return false;
  }
}

// TEMPLATE RENDERING

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Replace {{key}} placeholders (dot paths allowed). Unknown keys are left untouched,
 * so files containing Vue/Handlebars-style braces survive.
 */
export function render(input, data = {}, [open, close] = ["{{", "}}"]) {
  const pattern = new RegExp(`${escapeRegExp(open)}\\s*([\\w.-]+)\\s*${escapeRegExp(close)}`, "g");
  return input.replace(pattern, (match, key) => {
    const value = key.split(".").reduce((obj, k) => obj?.[k], data);
    return value === undefined || value === null ? match : String(value);
  });
}

// JSON MERGING (so stacked layers can each contribute to package.json)

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function deepMerge(a, b) {
  if (Array.isArray(a) && Array.isArray(b)) return [...new Set([...a, ...b])];
  if (isPlainObject(a) && isPlainObject(b)) {
    const out = { ...a };
    for (const key of Object.keys(b)) out[key] = key in a ? deepMerge(a[key], b[key]) : b[key];
    return out;
  }
  return b;
}

const sortKeys = (obj) => Object.fromEntries(Object.entries(obj).sort(([a], [b]) => a.localeCompare(b)));

export function mergePackageJson(baseText, extraText) {
  try {
    const merged = deepMerge(JSON.parse(baseText), JSON.parse(extraText));
    for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
      if (isPlainObject(merged[field])) merged[field] = sortKeys(merged[field]);
    }
    return JSON.stringify(merged, null, 2) + "\n";
  } catch {
    return extraText;
  }
}

// COPYING

/**
 * Recursively copy `source` into `target`.
 *
 * options:
 *  - ignore:   file/folder names to skip
 *  - rename:   map of template file name -> output name (e.g. _gitignore -> .gitignore)
 *  - data:     variables for `.tpl` files and {{vars}} in file/folder names
 *  - delimiters: [open, close], defaults to ["{{", "}}"]
 *  - dryRun:   do not touch the disk
 *  - written:  array that receives every output path (relative to target)
 *  - transform: sync (relPath, content) => string | void, applied to text files after rendering/merging;
 *               binary files are never passed through it
 *
 * An existing package.json in the target is merged with the incoming one rather than overwritten.
 */
export function copyDirectory(source, target, options = {}) {
  const {
    ignore = DEFAULT_COPY_IGNORE,
    rename = DEFAULT_RENAMES,
    data,
    delimiters,
    dryRun = false,
    written,
    transform,
  } = options;

  if (!fs.existsSync(source)) {
    throw new Error(`Template directory does not exist: ${source}`);
  }

  const renderName = (name) => (data ? render(name, data, delimiters) : name);

  const walk = (src, dest) => {
    if (!dryRun) fs.mkdirSync(dest, { recursive: true });

    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (ignore.includes(entry.name)) continue;
      const srcPath = path.join(src, entry.name);

      if (entry.isDirectory()) {
        walk(srcPath, path.join(dest, renderName(entry.name)));
        continue;
      }

      const isTemplate = entry.name.endsWith(TEMPLATE_SUFFIX);
      let outName = isTemplate ? entry.name.slice(0, -TEMPLATE_SUFFIX.length) : entry.name;
      outName = rename[outName] ?? renderName(outName);

      const destPath = path.join(dest, outName);
      written?.push(path.relative(target, destPath));
      if (dryRun) continue;

      let content = isTemplate
        ? render(fs.readFileSync(srcPath, "utf-8"), data, delimiters)
        : null;

      if (outName === "package.json" && fs.existsSync(destPath)) {
        content = mergePackageJson(
          fs.readFileSync(destPath, "utf-8"),
          content ?? fs.readFileSync(srcPath, "utf-8")
        );
      }

      if (transform) {
        let fromDisk = false;
        if (content === null) {
          const buffer = fs.readFileSync(srcPath);
          const text = buffer.toString("utf-8");
          // Skip binary (or non-UTF-8) files so they are copied byte for byte.
          if (!buffer.includes(0) && !text.includes("\uFFFD")) {
            content = text;
            fromDisk = true;
          }
        }
        if (content !== null) {
          const out = transform(path.relative(target, destPath), content);
          if (typeof out === "string" && !(fromDisk && out === content)) content = out;
          else if (fromDisk) content = null;
        }
      }

      if (content === null) fs.copyFileSync(srcPath, destPath);
      else fs.writeFileSync(destPath, content);
    }
  };

  walk(source, target);
}

// PACKAGE.JSON HELPERS

export function updatePackageJson(targetDir, patch = {}) {
  const pkgPath = path.join(targetDir, "package.json");
  if (!fs.existsSync(pkgPath)) return;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
    fs.writeFileSync(pkgPath, JSON.stringify({ ...pkg, ...patch }, null, 2) + "\n");
  } catch {
    // Ignore malformed package.json
  }
}

export function updatePackageJsonName(targetDir, newName) {
  updatePackageJson(targetDir, { name: newName });
}

// EXTERNAL TEMPLATES

/**
 * Resolve a template from a local folder, `user/repo`, `gh:user/repo`, or a git URL (optionally `#ref`).
 * Returns { dir, cleanup }.
 */
export function resolveExternalTemplate(spec, cwd = process.cwd()) {
  const local = path.resolve(cwd, spec);
  if (fs.existsSync(local) && fs.statSync(local).isDirectory()) {
    return { dir: local, cleanup() {} };
  }

  const [repo, ref] = spec.split("#");
  const isUrl = /^(https?:\/\/|ssh:\/\/|git@|file:\/\/)/.test(repo);
  const shorthand = repo.replace(/^(gh|github):/, "");
  if (!isUrl && !/^[\w.-]+\/[\w.-]+$/.test(shorthand)) {
    throw new Error(`Could not resolve template "${spec}".`);
  }
  if (ref && !/^[\w][\w./-]*$/.test(ref)) {
    throw new Error(`Invalid git ref "${ref}".`);
  }

  const url = isUrl ? repo : `https://github.com/${shorthand}.git`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scaffold-"));
  const cleanup = () => fs.rmSync(tmp, { recursive: true, force: true });

  try {
    execFileSync(
      "git",
      ["clone", "--depth", "1", ...(ref ? ["--branch", ref] : []), "--", url, tmp],
      { stdio: "ignore" }
    );
  } catch {
    cleanup();
    throw new Error(`Could not fetch template "${spec}". Is git installed and the repository public?`);
  }

  fs.rmSync(path.join(tmp, ".git"), { recursive: true, force: true });
  return { dir: tmp, cleanup };
}

// DIRECTORY STATE

export function isDirectoryEmpty(directory, ignorePatterns = DEFAULT_IGNORE_PATTERNS) {
  if (!fs.existsSync(directory)) return true;
  return fs.readdirSync(directory).filter((file) => !ignorePatterns.includes(file)).length === 0;
}

function emptyDirectory(dir, preserve) {
  if (dir === path.parse(dir).root || dir === os.homedir()) {
    throw new Error(`Refusing to remove the contents of "${dir}".`);
  }
  for (const entry of fs.readdirSync(dir)) {
    if (preserve.includes(entry)) continue;
    fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
  }
}

/**
 * Decide what to do when the target directory already has files.
 * Returns "create" (fresh start) or "ignore" (merge into existing files).
 *
 * options: { ignore, force, yes, dryRun, preserve }
 *  - force:  merge without asking
 *  - yes:    non-interactive; fails instead of prompting
 *  - preserve: entries kept when the user chooses "remove" (defaults to [".git"])
 */
export async function handleExistingDirectory(targetDir, options = {}) {
  const {
    ignore = DEFAULT_IGNORE_PATTERNS,
    force = false,
    yes = false,
    dryRun = false,
    preserve = [".git"],
  } = options;

  if (isDirectoryEmpty(targetDir, ignore)) return "create";
  if (force || dryRun) return "ignore";
  if (yes) {
    throw new Error(`Target directory "${targetDir}" is not empty. Re-run with --force to merge into it.`);
  }

  const { action } = await inquirer.prompt([
    {
      type: "select",
      name: "action",
      message: "Target directory is not empty. Choose how to proceed:",
      choices: [
        { name: "Remove existing files and continue (keeps .git)", value: "remove" },
        { name: "Ignore files and continue (merge, overwriting duplicates)", value: "ignore" },
        { name: "Cancel operation", value: "cancel" },
      ],
    },
  ]);

  if (action === "cancel") throw new Error("Operation cancelled.");

  if (action === "remove") {
    emptyDirectory(targetDir, preserve);
    return "create";
  }

  return "ignore";
}