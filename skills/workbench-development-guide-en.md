# Workbench authoring (AGH)

A workbench is an AGH plugin package: satisfy the AGH plugin contract first, then contribute business UI and tools.

## Package contract

- `package.json` sets `"type": "module"` and `"exports": "./index.mjs"`;
- `agnes.plugins[0]` declares a named export (for example `main`), `apiRange: "^5.0.0"`, and lists the surfaces it really uses in `inject` (`tools`, `skills`, `slots`, ...);
- `engines.agh` is `">=0.1.0 <0.2.0"`, and `agnes.provides` matches the registered surfaces;
- the license is one of the SPI Identifiers allowed by the source manifest.

## Surfaces

- Tools: `ctx.tools.register` with a TypeBox object schema, all four boolean `meta` fields, and results shaped `{ content: [{ type: "text", text }] }`;
- Skills: `ctx.skills.register({ name, description, body })`, with `body` read from package files inside `apply`;
- UI: contribute panels through `agnes.clientDescriptors` and `ctx.slots.register('<slot>', component)`; browser modules are ESM and never rely on globals.

## Self-test

Pack with `agh plugins pack`, install into an isolated `AGH_HOME`, check package status and the tool inventory, and call the new tools; after trusting and enabling, check the panel and its error state. Classify failures as package contract, runtime, or host capability.
