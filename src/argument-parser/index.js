// ARGUMENT PARSING
//
// Supported syntax:
//   --key value | --key=value | -k value | --flag | --no-flag | -- (end of flags)
// Anything that is not a flag (or a flag value) is a positional; the first one is the project name.
// Known boolean flags never swallow the next token, so `--git my-app` works as expected.

const SHORT_ALIASES = {
  t: "type",
  l: "lang",
  g: "git",
  i: "install",
  p: "pm",
  y: "yes",
  f: "force",
  h: "help",
  v: "version",
};

const LONG_ALIASES = { language: "lang" };

const BOOLEAN_FLAGS = ["git", "install", "yes", "force", "dryRun", "help", "version"];

const toCamel = (key) => key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

const coerce = (value) => (value === "true" ? true : value === "false" ? false : value);

const asString = (value) => (typeof value === "string" ? value : undefined);

const asList = (value) => {
  if (value === false) return [];
  if (typeof value !== "string") return undefined;
  return value.split(",").map((s) => s.trim()).filter(Boolean);
};

/**
 * Low-level tokenizer.
 * @param {string[]} args
 * @param {{ shortAliases?: object, longAliases?: object, booleans?: string[] }} schema
 */
export function tokenize(args = [], schema = {}) {
  const shortAliases = { ...SHORT_ALIASES, ...schema.shortAliases };
  const longAliases = { ...LONG_ALIASES, ...schema.longAliases };
  const booleans = new Set([...BOOLEAN_FLAGS, ...(schema.booleans || [])].map(toCamel));

  const flags = {};
  const positionals = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg === "-" || !arg.startsWith("-")) {
      positionals.push(arg);
      continue;
    }

    const isLong = arg.startsWith("--");
    const body = arg.slice(isLong ? 2 : 1);
    const eq = body.indexOf("=");
    let rawKey = eq === -1 ? body : body.slice(0, eq);
    const inline = eq === -1 ? undefined : body.slice(eq + 1);

    let negated = false;
    if (isLong && rawKey.startsWith("no-")) {
      negated = true;
      rawKey = rawKey.slice(3);
    }

    const key = toCamel(
      isLong ? longAliases[rawKey] ?? rawKey : shortAliases[rawKey] ?? rawKey
    );

    if (negated) {
      flags[key] = false;
    } else if (inline !== undefined) {
      flags[key] = coerce(inline);
    } else if (booleans.has(key)) {
      flags[key] = true;
    } else {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    }
  }

  return { flags, positionals };
}

/**
 * High-level parser used by the scaffolder.
 * Known flags get their own field; every other flag lands in `options`
 * so presets can declare custom prompts that are answerable from the CLI.
 */
export function parseArgs(args = [], schema = {}) {
  const { flags, positionals } = tokenize(args, schema);
  const {
    type, lang, git, install, yes, force, dryRun, help, version, pm, template, features,
    ...options
  } = flags;

  return {
    projectName: positionals[0],
    projectType: asString(type),
    language: asString(lang),
    git,
    install,
    yes: !!yes,
    force: !!force,
    dryRun: !!dryRun,
    help: !!help,
    version: !!version,
    pm: asString(pm),
    template: asString(template),
    features: asList(features),
    options,
    positionals,
  };
}

// LEGACY HELPERS (kept for backwards compatibility)

export function getFlag(args, ...names) {
  for (let i = 0; i < args.length; i++) {
    for (const name of names) {
      if (args[i] === name) {
        const value = args[i + 1];
        return !value || value.startsWith("-") ? true : value;
      }
      if (args[i].startsWith(`${name}=`)) return coerce(args[i].slice(name.length + 1));
    }
  }
  return undefined;
}

export function getProjectNameFromArgs(args, schema) {
  return tokenize(args, schema).positionals[0];
}

// TEMPLATE / NAME HELPERS

export function getSupportedLanguagesFromTemplates(templates = {}) {
  return Object.entries(templates).reduce((acc, [type, entry]) => {
    // A preset mapped to a single template directory has no language dimension.
    acc[type] = entry && typeof entry === "object" ? Object.keys(entry) : [];
    return acc;
  }, {});
}

// "." (current directory) and nested paths such as "apps/web" are allowed.
const NAME_PATTERN = /^(\.|[a-zA-Z0-9_-]+(\/[a-zA-Z0-9_-]+)*)$/;

export function validateProjectName(value) {
  if (!value || !value.trim()) return "Project name is required.";
  if (!NAME_PATTERN.test(value)) {
    return 'Project name can only contain letters, numbers, hyphens, underscores, "/" for nested folders, or "." for the current directory.';
  }
  return true;
}

// Derive a valid npm package name from a folder name.
export function toPackageName(name) {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9-_.~]+/g, "-")
      .replace(/^[-_.]+/, "") || "app"
  );
}

export function resolveTemplate(projectType, language, templatesMap = {}) {
  const typeEntry = templatesMap[projectType];

  if (typeof typeEntry === "string") return typeEntry;

  const template = typeEntry?.[language];
  if (!template) {
    throw new Error(
      `No template resolved for type: "${projectType}"${
        language ? ` + lang: "${language}"` : ""
      }.`
    );
  }
  return template;
}