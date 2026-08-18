#!/usr/bin/env node

import path from "node:path";
import { fileURLToPath } from "node:url";
import { createScaffolder } from '../src/index.js';
import pc from 'picocolors';

const templates = {
  spa: { js: "spa-js", ts: "spa-ts", jsx: "spa-jsx", tsx: "spa-tsx" },
  fbr: { js: "fbr-js", ts: "fbr-ts", jsx: "fbr-jsx" },
  ssr: { js: "ssr-js", ts: "ssr-ts" },
};

const languages = {
  js: pc.yellowBright("JavaScript"),
  ts: pc.blueBright("TypeScript"),
  jsx: pc.cyanBright("JSX"),
  tsx: pc.magentaBright("TSX"),
};

const projectTypes = [
  { label: "Single Page App", name: "spa" },
  { label: "Single Page App — File-based Router", name: "fbr" },
  { label: "Server-Side Rendering", name: "ssr" },
  {
    label: "Extra",
    name: "extra",
    // Custom action executed instead of standard template copying
    action: async (config, { targetDir }) => {
      console.log(`\n${pc.yellow("Executing custom setup script...")}\n`);
      // Run custom shell command, clone a remote git repo, or execute custom logic
      // e.g., execSync("git clone https://github.com/my-org/extra-template.git .", { cwd: targetDir });
    },
  },
];

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const cli = createScaffolder({
  templatesDir: "../templates",
  templates,
  languages,
  projectTypes,
})

cli.run()