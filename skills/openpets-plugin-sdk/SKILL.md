---
name: openpets-plugin-sdk
description: Write or review an OpenPets desktop-pet plugin against the SDK4 contract (manifest permissions, ctx namespaces, bubbles, commands, schedules, storage) and check it before shipping.
---

# OpenPets plugin SDK (SDK4)

Use this when the task is to write, review or debug a plugin for the OpenPets desktop pet app, or to answer a question about what an OpenPets plugin may do.

## What a plugin is

An OpenPets plugin is a single browser-style JavaScript file. The app injects an `OpenPetsPlugin` global into its sandbox and hands `start(ctx)` the SDK context:

```js
/// <reference types="@open-pets/plugin-sdk" />

OpenPetsPlugin.register({
  async start(ctx) {
    await ctx.pet.speak('Hello!') // pet:speak
    await ctx.pet.perform('greet') // pet:reaction
  },
})
```

The package `@open-pets/plugin-sdk` is types plus a test kit. It has no runtime to import at plugin time; the desktop app supplies the implementation. Do not add a bundler, a fetch shim or a fake `OpenPetsPlugin` to make examples run — write the plugin file the app loads.

## The contract, by namespace

- Always available, no permission: `ctx.config`, `ctx.log`, `ctx.assets`, `ctx.system.info`, `ctx.t`, `ctx.locale`.
- `ctx.pet` is an alias for `ctx.pets.default`; `ctx.pets.get(companionId)` returns a full handle for one companion, `ctx.pets.list()` needs `pets:read`, and `show`/`hide` need `pets:manage`.
- Reactions and semantic states come from the companion surface on that handle: `ctx.pet.perform(actionId)` and `ctx.pet.holdState(state)` need `pet:reaction`, `ctx.pet.capabilities()` needs `pets:read`, and `ctx.pet.setScale()` needs `pet:animate`. Core action ids are `greet`, `acknowledge`, `celebrate`, `error`, `eat` and `petted`; a package-local id looks like `pet:<package>:<action>`.
- Everything else is gated. Ask `openpets_sdk_reference` with `topic: "permission-map"` before assuming a call is allowed, and with `topic: "permissions"` for the full list of 34 SDK4 permission ids.
- Bubbles are descriptors, never markup: `ctx.ui.bubble({ text, markdown, icon, tone, durationMs, sticky, priority })`. Buttons and inputs need `pet:interact`; the pinned slot needs `pet:pin`. Body media is icon-only — use `indicator` when a message also needs an icon. Long text uses `dynamic: true` and stays under 2,000 characters.
- Commands: `ctx.commands.register({ id, title, form }, handler)` needs `commands`; ids are 1-64 chars of `[A-Za-z0-9._:-]`; form field types use lowercase `multiselect`.
- Scheduling: `once`, `every`, `daily`, `cron`, `at` under `ctx.schedule`, permission `schedule`. The host cancels a plugin's schedules when it stops, so `stop()` rarely needs to.
- State: `ctx.storage.get/set/delete/keys/subscribe` for a few MB of per-plugin data; `ctx.secrets` for credentials; `ctx.config.get/onChange` for user settings declared in the manifest `configSchema`.
- Events: `ctx.events.on(name, handler)` needs `events`, and subscribing to `pet:drop` needs `pet:drop` as well. `ctx.pet.onTick` is the behavior loop and also needs `events`.
- Files and audio: `ctx.audio.importUserSound(file)` needs `audio` and `files` together.
- Network: `ctx.net.fetch` / `ctx.net.stream` need `network`, and any method other than GET also needs `network:write`. `ctx.http.fetch` is the GET-only v2 alias. Never ship a plugin that calls a server the README does not name.

## Manifest

```json
{
  "name": "stretch-reminder",
  "version": "0.1.0",
  "permissions": ["pet:speak", "schedule", "storage"],
  "configSchema": {
    "interval": { "type": "select", "options": ["low", "high"], "label": "Reminder frequency" }
  }
}
```

- `permissions` is the whole security story: a namespace that is not declared does not work, and a permission is only granted after the user approves it.
- `configSchema` field types are `text`, `textarea`, `number`, `boolean`, `select`, `time`, `date`, `list`, `multiSelect`, `sound`.
- Translate strings the plugin composes at runtime with `ctx.t(key, vars)`; static manifest strings use the `$t:key` form.

## Checking a plugin

1. Run `openpets_plugin_doctor` with the manifest text and the entry file text. It reports unknown or deprecated permissions, bad `configSchema` field types, ids that break the documented shapes, and — most useful — every `ctx.<namespace>.<method>` call whose permission the manifest does not declare.
2. Treat `error` rows as blocking and `warn` rows as "this call will fail or be refused at runtime". `note` rows are context, including calls the checker's permission table does not cover; confirm those against the `Requires ...` comment in the SDK declarations.
3. Ask `openpets_sdk_reference` for the topic the finding names (`bubbles`, `commands`, `schedule`, `events`, `assets`, `config`, `companion`, `testing`) instead of guessing a field name.

The checker is text-only: it does not execute the plugin and does not talk to the desktop app. If the author has the upstream test kit, the real check is their own `createTestHarness` run — `topic: "testing"` describes it: `createTestHarness(register, { permissions, config })`, `await h.start()`, `await h.clock.advance('90m')`, `h.expectSpoke(/stretch/i)`. Do not present a static report as proof that a plugin works in the app.
