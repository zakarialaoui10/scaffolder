#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import inquirer from "inquirer";
import pc from "picocolors";

import {
  SUPPORTED_PACKAGE_MANAGERS,
  detectPackageManager,
  getRunCommand,
  detectRunScript,
  installDependencies,
  initGitRepository,
  isDirectoryEmpty,
  copyDirectory,
  updatePackageJsonName,
  handleExistingDirectory,
  resolveExternalTemplate,
  render,
} from "./fs-utils/index.js";

import {
  buildContext,
  buildTransform,
  log,
  makeRunner,
  runFailureHooks,
  runHook,
  validateHooks,
} from "./hooks/index.js";

import {
  getSupportedLanguagesFromTemplates,
  validateProjectName,
  toPackageName,
  resolveTemplate,
  parseArgs,
} from "./argument-parser/index.js";

/*
 * PRESET SHAPE (everything except `name` is optional)
 *
 * {
 *   name: "react",
 *   label: "React + Vite",
 *   languages: ["js", "ts"]              // -> templates "react-js", "react-ts"
 *            | { js: "dir-a", ts: "dir-b" },
 *   template: "react",                   // single directory, no language dimension
 *   prompts: [                           // extra questions, also answerable via --<name>
 *     { name: "router", type: "confirm", message: "Add a router?", default: true,
 *       when: (answers) => answers.language === "ts" },
 *   ],
 *   features: [                          // stackable add-on layers (checkbox / --features a,b)
 *     { name: "tailwind", label: "Tailwind CSS", template: "features/tailwind", default: false },
 *   ],
 *   install: false,                      // never ask about installing (non-Node templates)
 *   nextSteps: ["cd {{name}}", "make run"] | (ctx) => [...],
 *   hooks: { afterCopy: (ctx) => {} },   // lifecycle hooks for this preset only (see ./hooks)
 *   action: async (config, ctx) => {},   // fully custom behaviour, replaces template copying
 * }
 */

// DEFAULT CONFIGURATIONS

export const DEFAULT_LANGUAGE_NAMES = {
  js: pc.yellowBright("JavaScript"),
  ts: pc.blueBright("TypeScript"),
  jsx: pc.cyanBright("JSX"),
  tsx: pc.magentaBright("TSX"),
};

// FILE SYSTEM & SHELL UTILITIES

export const DEFAULT_UTILS = {
  installDependencies,
  initGitRepository,
  isDirectoryEmpty,
  copyDirectory,
  handleExistingDirectory,
  updatePackageJsonName,
  resolveExternalTemplate,
};

// PATH RESOLUTION UTILITY

function getCallerDir() {
  const originalPrepareStackTrace = Error.prepareStackTrace;
  try {
    Error.prepareStackTrace = (_, stack) => stack;
    const err = new Error();
    const stack = err.stack;
    Error.prepareStackTrace = originalPrepareStackTrace;

    const currentFile = fileURLToPath(import.meta.url);
    for (const frame of stack) {
      const fileName = frame.getFileName();
      if (fileName && fileName.startsWith("file://")) {
        const parsedPath = fileURLToPath(fileName);
        if (parsedPath !== currentFile) {
          return path.dirname(parsedPath);
        }
      }
    }
  } catch {
    Error.prepareStackTrace = originalPrepareStackTrace;
  }
  return process.cwd();
}

// HELPER: Convert presets array into templates mapping
function buildTemplatesMap(presets = []) {
  const templatesMap = {};

  for (const item of presets) {
    if (!item.name || item.action) continue;

    if (Array.isArray(item.languages)) {
      templatesMap[item.name] = Object.fromEntries(
        item.languages.map((lang) => [lang, `${item.name}-${lang}`])
      );
    } else if (item.languages && typeof item.languages === "object") {
      templatesMap[item.name] = item.languages;
    } else {
      templatesMap[item.name] = item.template ?? item.name;
    }
  }

  return templatesMap;
}

// Boolean prompts must be known to the arg parser, otherwise `--router my-app` would eat "my-app".
function collectBooleanFlags(presets = []) {
  return presets.flatMap((p) =>
    (p.prompts || []).filter((q) => q.type === "confirm").map((q) => q.name)
  );
}

// PROMPT ENGINE

const choiceValues = (choices = []) =>
  choices.map((c) => (c && typeof c === "object" ? c.value ?? c.name : c));

function defaultAnswer(question) {
  if (question.default !== undefined) return question.default;
  switch (question.type) {
    case "confirm":
      return true;
    case "checkbox":
      return [];
    case "select":
    case "list":
      return choiceValues(question.choices)[0];
    default:
      return "";
  }
}

// With --yes every question resolves to its default and nothing is ever prompted.
function createAsker(yes) {
  return async (question) => {
    if (yes) return defaultAnswer(question);
    const { value } = await inquirer.prompt([{ ...question, name: "value" }]);
    return value;
  };
}

function coerceAnswer(question, raw) {
  if (question.type === "checkbox") {
    return (typeof raw === "string" ? raw.split(",") : []).map((s) => s.trim()).filter(Boolean);
  }
  if (question.type === "confirm") return raw === true || raw === "true";
  if (question.type === "select" || question.type === "list") {
    const allowed = choiceValues(question.choices);
    if (allowed.length && !allowed.includes(raw)) {
      throw new Error(`Invalid value "${raw}" for --${question.name}. Expected one of: ${allowed.join(", ")}.`);
    }
  }
  return raw;
}

async function runPrompts(prompts = [], flagValues = {}, ask, context = {}) {
  const answers = {};
  for (const { when, ...question } of prompts) {
    if (when && !when({ ...context, ...answers })) continue;
    const provided = flagValues[question.name];
    answers[question.name] =
      provided !== undefined ? coerceAnswer(question, provided) : await ask(question);
  }
  return answers;
}

async function selectFeatures(available = [], requested, ask) {
  if (available.length === 0) return [];
  const names = available.map((f) => f.name);

  if (requested !== undefined) {
    const unknown = requested.filter((n) => !names.includes(n));
    if (unknown.length) {
      throw new Error(`Unknown feature(s): ${unknown.join(", ")}. Available: ${names.join(", ")}.`);
    }
    return requested;
  }

  return ask({
    type: "checkbox",
    message: "Add-ons:",
    choices: available.map((f) => ({ name: f.label || f.name, value: f.name, checked: !!f.default })),
    default: available.filter((f) => f.default).map((f) => f.name),
  });
}

async function askGitAndInstall(args, ask, preset = {}) {
  const git =
    args.git ?? (await ask({ type: "confirm", message: "Initialize a new Git repository?", default: true }));
  const install =
    preset.install === false
      ? false
      : args.install ?? (await ask({ type: "confirm", message: "Install dependencies?", default: true }));
  return { git, install };
}

export async function getProjectConfig(rawArgs = process.argv.slice(2), configOptions = {}) {
  const {
    presets = [],
    languages = DEFAULT_LANGUAGE_NAMES,
    defaultProjectName = "my-app",
    templatesMap = {},
    allowExternal = false,
  } = configOptions;

  const args = parseArgs(rawArgs, { booleans: collectBooleanFlags(presets) });
  const ask = createAsker(args.yes);
  const supportedLanguages = getSupportedLanguagesFromTemplates(templatesMap);

  if (args.pm && !SUPPORTED_PACKAGE_MANAGERS.includes(args.pm)) {
    throw new Error(`Unsupported package manager "${args.pm}". Use one of: ${SUPPORTED_PACKAGE_MANAGERS.join(", ")}.`);
  }
  const common = { yes: args.yes, force: args.force, dryRun: args.dryRun, pm: args.pm };

  // 1. Project name
  let projectName = args.projectName;
  if (!projectName) {
    projectName = await ask({
      type: "input",
      message: "Project name:",
      default: defaultProjectName,
      validate: validateProjectName,
    });
  }
  const nameError = validateProjectName(projectName);
  if (nameError !== true) throw new Error(nameError);

  // 2. External template (local folder, user/repo, git URL) bypasses presets entirely
  if (args.template) {
    if (!allowExternal) throw new Error("External templates are not enabled for this scaffolder.");
    const { git, install } = await askGitAndInstall(args, ask);
    return {
      projectName,
      projectType: null,
      language: null,
      features: [],
      answers: { ...args.options },
      external: args.template,
      git,
      install,
      ...common,
    };
  }

  // 3. Preset
  if (presets.length === 0) throw new Error("No presets are configured for this scaffolder.");

  let projectType = args.projectType;
  if (!projectType && presets.length === 1) projectType = presets[0].name;
  if (!projectType) {
    projectType = await ask({
      type: "select",
      message: "Select a preset:",
      choices: presets.map((p) => ({ name: p.label || p.name, value: p.name })),
    });
  }

  const preset = presets.find((p) => p.name === projectType);
  if (!preset) {
    throw new Error(`Invalid preset "${projectType}". Available: ${presets.map((p) => p.name).join(", ")}.`);
  }

  // 4. Language (template presets only)
  let language = null;
  if (!preset.action) {
    const validLanguages = supportedLanguages[projectType] || [];
    if (validLanguages.length > 0) {
      language = args.language;
      if (language === undefined) {
        language = await ask({
          type: "select",
          message: "Language:",
          choices: validLanguages.map((val) => ({ name: languages[val] || val, value: val })),
        });
      } else if (!validLanguages.includes(language)) {
        throw new Error(`Language "${language}" is not supported for ${projectType}.`);
      }
    }
  }

  // 5. Preset-specific prompts and add-on features
  const answers = await runPrompts(preset.prompts, args.options, ask, { language, type: projectType });

  // Custom actions own everything after this point
  if (preset.action) {
    return { projectName, projectType, language: null, features: [], answers, git: false, install: false, ...common };
  }

  const features = await selectFeatures(preset.features, args.features, ask);

  // 6. Git & install
  const { git, install } = await askGitAndInstall(args, ask, preset);

  return { projectName, projectType, language, features, answers, git, install, ...common };
}

// GENERATOR CORE LOGIC

/**
 * Copy `shared` -> main template -> feature layers into targetDir, in that order.
 * All layer directories are validated before anything is written.
 */
export function copyTemplates(templateName, targetDir, templatesDir, options = {}) {
  const { sharedDirName = "shared", extraLayers = [], copyDirFn = copyDirectory, copyOptions = {} } = options;

  const layers = [];
  const sharedTemplate = sharedDirName ? path.join(templatesDir, sharedDirName) : null;
  if (sharedTemplate && fs.existsSync(sharedTemplate)) layers.push(sharedTemplate);

  for (const name of [templateName, ...extraLayers]) {
    const dir = path.join(templatesDir, name);
    if (!fs.existsSync(dir)) throw new Error(`Template directory "${dir}" does not exist.`);
    layers.push(dir);
  }

  for (const dir of layers) copyDirFn(dir, targetDir, copyOptions);
}

function printNextSteps({ preset, data, targetDir, install, pkgManager, config }) {
  let steps;
  if (preset?.nextSteps) {
    steps = [].concat(typeof preset.nextSteps === "function" ? preset.nextSteps({ ...config, data }) : preset.nextSteps);
    steps = steps.map((s) => render(s, data));
  } else {
    steps = [];
    const rel = path.relative(process.cwd(), targetDir);
    if (rel) steps.push(`cd ${/\s/.test(rel) ? JSON.stringify(rel) : rel}`);
    if (fs.existsSync(path.join(targetDir, "package.json"))) {
      if (!install) steps.push(`${pkgManager} install`);
      const script = detectRunScript(targetDir);
      if (script) steps.push(getRunCommand(pkgManager, script));
    }
  }
  if (steps.length === 0) return;

  console.log(`\n${pc.dim("Next steps:")}`);
  for (const step of steps) console.log(`  ${pc.cyan(step)}`);
  console.log("");
}

export async function createProject(initialConfig, options = {}) {
  const {
    templatesDir,
    templatesMap = {},
    presets = [],
    utils = {},
    hooks = {},
    sharedDirName = "shared",
    variables = {},
    copyOptions = {},
  } = options;

  const activeUtils = { ...DEFAULT_UTILS, ...utils };
  let config = initialConfig;
  let preset = presets.find((p) => p.name === config.projectType);
  let ctx = buildContext(config, {
    preset,
    utils: activeUtils,
    log,
    run: makeRunner({ cwd: process.cwd(), dryRun: config.dryRun }),
  });

  // Hooks of the global set, then of the selected preset
  const sources = () => [hooks, preset?.hooks];
  const fire = (name, extra = {}) => {
    ctx = { ...ctx, ...extra };
    return runHook(name, ctx, sources(), { dryRun: config.dryRun });
  };

  try {
    // afterPrompt may replace the config (and therefore the preset)
    ctx = await runHook("afterPrompt", ctx, sources(), { dryRun: config.dryRun });
    config = ctx.config;
    preset = presets.find((p) => p.name === config.projectType);

    const {
      projectName,
      projectType,
      language,
      features = [],
      answers = {},
      git,
      install,
      external,
      force = false,
      yes = false,
      dryRun = false,
      pm,
    } = config;

    const targetDir = path.resolve(process.cwd(), projectName);
    const packageName = toPackageName(path.basename(targetDir));
    const pkgManager = pm || detectPackageManager();

    // Variables available to `.tpl` files, file names and nextSteps. Hooks may add keys.
    const data = {
      ...variables,
      ...answers,
      name: packageName,
      projectName,
      type: projectType,
      language,
      pm: pkgManager,
      year: new Date().getFullYear(),
    };

    ctx = buildContext(config, {
      preset,
      targetDir,
      packageName,
      data,
      pm: pkgManager,
      dryRun,
      createdNewDir: !fs.existsSync(targetDir),
      utils: activeUtils,
      log,
      run: makeRunner({ cwd: targetDir, dryRun }),
    });

    await fire("beforeCreate");

    // Prepare target directory
    const directoryMode = await activeUtils.handleExistingDirectory(targetDir, { force, yes, dryRun });
    if (directoryMode === "ignore") {
      console.log(`\n${pc.dim("Existing files will be preserved (duplicates are overwritten).")}`);
    }

    // --- CUSTOM ACTION BRANCH ---
    if (preset?.action) {
      if (dryRun) {
        console.log(`\n${pc.dim("Dry run: would run the custom action for")} ${pc.cyan(projectType)}.\n`);
        return;
      }
      fs.mkdirSync(targetDir, { recursive: true });
      await preset.action(config, { targetDir, utils: activeUtils, data, packageName });
      await fire("afterCreate");
      return;
    }

    // --- STANDARD TEMPLATE BRANCH ---
    const written = [];
    const transform = buildTransform(sources(), { config, targetDir, data, packageName });
    const mergedCopyOptions = { data, dryRun, written, transform, ...copyOptions };
    const copyDirFn = (src, dest, opts) => activeUtils.copyDirectory(src, dest, opts);

    let templateLabel;
    let cleanup = () => {};

    try {
      if (external) {
        const resolved = activeUtils.resolveExternalTemplate(external);
        cleanup = resolved.cleanup;
        templateLabel = external;
        announce(templateLabel, targetDir, dryRun);
        await fire("beforeCopy");
        if (!dryRun) fs.mkdirSync(targetDir, { recursive: true });
        activeUtils.copyDirectory(resolved.dir, targetDir, mergedCopyOptions);
      } else {
        const template = resolveTemplate(projectType, language, templatesMap);
        const extraLayers = features.map((featureName) => {
          const feature = preset.features.find((f) => f.name === featureName);
          return render(feature.template ?? `features/${featureName}`, { type: projectType, language, name: featureName });
        });
        templateLabel = [template, ...extraLayers].join(" + ");
        announce(templateLabel, targetDir, dryRun);
        await fire("beforeCopy");
        if (!dryRun) fs.mkdirSync(targetDir, { recursive: true });
        copyTemplates(template, targetDir, templatesDir, {
          sharedDirName,
          extraLayers,
          copyDirFn,
          copyOptions: mergedCopyOptions,
        });
      }
    } finally {
      cleanup();
    }

    if (dryRun) {
      console.log(`\n${pc.dim("Files that would be written:")}`);
      for (const file of written) console.log(`  ${pc.cyan(file)}`);
    } else {
      activeUtils.updatePackageJsonName(targetDir, packageName);
      console.log(`\n${pc.green("✓")} Project created successfully!`);
    }

    await fire("afterCopy", { written });

    if (git) {
      await fire("beforeGit");
      let gitInitialized = false;
      if (!dryRun) gitInitialized = activeUtils.initGitRepository(targetDir) !== false;
      await fire("afterGit", { gitInitialized });
    }

    if (install) {
      await fire("beforeInstall");
      let installed = false;
      if (!dryRun) {
        installed = activeUtils.installDependencies(targetDir, pkgManager) !== false;
        if (installed) console.log(`\n${pc.green("✓")} Dependencies installed!`);
      }
      await fire("afterInstall", { installed });
    }

    await fire("afterCreate");

    if (dryRun) {
      console.log(`\n${pc.dim("Dry run: nothing was written.")}\n`);
    } else {
      printNextSteps({ preset, data, targetDir, install, pkgManager, config });
    }
  } catch (error) {
    await runFailureHooks(error, ctx, sources(), { dryRun: config.dryRun });
    throw error;
  }
}

function announce(template, targetDir, dryRun) {
  console.log(`\n${pc.dim(dryRun ? "Planning project (dry run)..." : "Creating project...")}`);
  console.log(`${pc.dim("Template:")} ${pc.cyan(template)}`);
  console.log(`${pc.dim("Location:")} ${pc.cyan(targetDir)}`);
}

// HELP TEXT

function formatHelp({ name, presets, languages, allowExternal }) {
  const rows = [
    ["-t, --type <preset>", "Preset to use"],
    ["-l, --lang <language>", "Language variant of the preset"],
    ["    --features <a,b>", "Comma-separated add-ons (--no-features for none)"],
    ["-g, --git / --no-git", "Initialize (or skip) a Git repository"],
    ["-i, --install / --no-install", "Install (or skip) dependencies"],
    ["-p, --pm <manager>", SUPPORTED_PACKAGE_MANAGERS.join(" | ")],
    ["-y, --yes", "Accept defaults and never prompt"],
    ["-f, --force", "Write into a non-empty directory"],
    ["    --dry-run", "Show what would be written"],
    ["-h, --help / -v, --version", ""],
  ];
  if (allowExternal) rows.splice(2, 0, ["    --template <src>", "Local folder, user/repo or git URL (append #ref)"]);

  const width = Math.max(...rows.map(([flag]) => flag.length)) + 2;
  const out = [`${pc.bold("Usage:")} ${name} [project-name] [options]`, "", pc.bold("Options:")];
  for (const [flag, desc] of rows) out.push(`  ${flag.padEnd(width)}${desc}`);

  if (presets.length) {
    out.push("", pc.bold("Presets:"));
    for (const p of presets) {
      const langs = Array.isArray(p.languages) ? p.languages : p.languages ? Object.keys(p.languages) : [];
      const extras = [
        langs.length ? `languages: ${langs.join(", ")}` : null,
        p.features?.length ? `features: ${p.features.map((f) => f.name).join(", ")}` : null,
        ...(p.prompts || []).map((q) => `--${q.name}`),
      ].filter(Boolean);
      out.push(`  ${p.name.padEnd(width)}${p.label || ""}${extras.length ? pc.dim(` (${extras.join("; ")})`) : ""}`);
    }
  }
  return out.join("\n");
}

// MAIN FACTORY ENTRYPOINT

export function createScaffolder(configOverrides = {}) {
  const {
    name = "create-app",
    version,
    languages = DEFAULT_LANGUAGE_NAMES,
    presets = [],
    defaultProjectName = "my-app",
    templatesDir = "../templates",
    baseDir,
    sharedDirName = "shared",
    allowExternal = false,
    variables = {},
    copyOptions = {},
    utils = {},
    hooks = {},
  } = configOverrides;

  // 0. Fail fast on misspelled hook names
  validateHooks(hooks);
  for (const p of presets) validateHooks(p.hooks, `hooks in preset "${p.name}"`);

  // 1. Build templatesMap from presets
  const templatesMap = buildTemplatesMap(presets);

  // 2. Resolve directory of caller repo (override with `baseDir`)
  const callerDir = baseDir ?? getCallerDir();
  const resolvedTemplatesDir = path.isAbsolute(templatesDir)
    ? templatesDir
    : path.resolve(callerDir, templatesDir);

  const resolvedUtils = { ...DEFAULT_UTILS, ...utils };

  const configOptions = { templatesMap, presets, languages, defaultProjectName, allowExternal };
  const createOptions = {
    templatesDir: resolvedTemplatesDir,
    templatesMap,
    presets,
    utils: resolvedUtils,
    hooks,
    sharedDirName,
    variables,
    copyOptions,
  };

  return {
    templatesMap,

    /** CLI entry: parse argv, prompt for what is missing, generate the project. */
    async run(args = process.argv.slice(2)) {
      try {
        const parsed = parseArgs(args, { booleans: collectBooleanFlags(presets) });
        if (parsed.help) {
          console.log(formatHelp({ name, presets, languages, allowExternal }));
          return;
        }
        if (parsed.version && version) {
          console.log(version);
          return;
        }

        const config = await getProjectConfig(args, configOptions);
        await createProject(config, createOptions);
      } catch (error) {
        // Covers failures before createProject (prompts, validation); deduplicated for later ones.
        await runFailureHooks(
          error,
          buildContext({}, { utils: resolvedUtils, log, run: makeRunner({ cwd: process.cwd() }) }),
          [hooks]
        );
        if (error?.name === "ExitPromptError") {
          console.log(`\n${pc.dim("Cancelled.")}`);
          process.exit(0);
        }
        console.error(`\n${pc.red("✖")} ${error.message}\n`);
        process.exit(1);
      }
    },

    /** Programmatic API: resolve a config from argv-style input without generating anything. */
    prompt(args = []) {
      return getProjectConfig(args, configOptions);
    },

    /** Programmatic API: generate a project from an explicit config. Throws on failure. */
    create(config) {
      return createProject(config, createOptions);
    },
  };
}