# scafy
An extensible, framework-agnostic engine for building custom create-* CLI scaffolding tools.

## Install

```bash
npm i scafy
```

## Usage

```js 
import { createScaffolder } from 'scafy';

export const templates = {
  spa: { js: "spa-js", ts: "spa-ts", jsx: "spa-jsx", tsx: "spa-tsx" },
  fbr: { js: "fbr-js", ts: "fbr-ts", jsx: "fbr-jsx" },
  ssr: { js: "ssr-js", ts: "ssr-ts" },
};

export const languagesNames = {
  js: pc.yellowBright("JavaScript"),
  ts: pc.blueBright("TypeScript"),
  jsx: pc.cyanBright("JSX"),
  tsx: pc.magentaBright("TSX"),
};

export const projectTypes = [
  { name: "Single Page App", value: "spa" },
  { name: "Single Page App — File-based Router", value: "fbr" },
  { name: "Server-Side Rendering", value: "ssr" },
  {
    name: "Extra",
    value: "extra",
    // Custom action executed instead of standard template copying
    action: async (config, { targetDir }) => {
      console.log(`\n${pc.yellow("Executing custom setup script...")}\n`);
      // Run custom shell command, clone a remote git repo, or execute custom logic
      // e.g., execSync("git clone https://github.com/my-org/extra-template.git .", { cwd: targetDir });
    },
  },
];
createScaffolder({
  templates,
  languageNames,
  projectTypes,
})
```

## Key Features

- Universal Package Manager Support: Auto-detects `npm`, `pnpm`, `yarn`, and `bun` environments seamlessly.
- Flexible Project Routing: Support both folder-based template copying and custom script/action execution.
- Smart Prompt Engine: Out-of-the-box interactive CLI prompts with clean argument parsing fallback.
- Custom Extensibility: Lifecycle hooks (beforeCreate, afterCreate) and custom utility overrides.
- Framework Agnostic: Works for React, Vue, Svelte, Node, Monorepos, or pure shell script generators.
