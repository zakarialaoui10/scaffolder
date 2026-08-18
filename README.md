# scaffolder
An extensible, framework-agnostic engine for building custom create-* CLI scaffolding tools.

## Key Features

- Universal Package Manager Support: Auto-detects `npm`, `pnpm`, `yarn`, and `bun` environments seamlessly.
- Flexible Project Routing: Support both folder-based template copying and custom script/action execution.
- Smart Prompt Engine: Out-of-the-box interactive CLI prompts with clean argument parsing fallback.
- Custom Extensibility: Lifecycle hooks (beforeCreate, afterCreate) and custom utility overrides.
- Framework Agnostic: Works for React, Vue, Svelte, Node, Monorepos, or pure shell script generators.
