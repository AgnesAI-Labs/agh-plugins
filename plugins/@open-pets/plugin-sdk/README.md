# OpenPets Plugin SDK (SDK4) for Agnes Harness

`@open-pets/plugin-sdk@5.0.0` is the plugin contract for the [OpenPets](https://openpets.dev) desktop pet app: TypeScript declarations for the `ctx` the app injects, plus a deterministic test kit. There is no server to call and no runtime to import — the app supplies the implementation.

This package carries the contract into the harness so a plugin can be written and checked here:

- **`openpets_sdk_reference`** (read-only tool) prints one part of SDK4: permissions, `ctx` namespaces, the `ctx.<namespace>.<method>` → permission table, bubble/command/schedule/event/asset/companion shapes, `configSchema` field types and id shapes.
- **`openpets_plugin_doctor`** (read-only tool) reads a plugin manifest and entry source as text and reports what will not work: unknown or deprecated permissions, bad `configSchema` types, ids outside the documented shapes, and permissions a `ctx.*` call needs but the manifest does not declare.
- **`openpets-plugin-sdk`** (skill) states how to write a plugin and how to check one.

## Use

```js
OpenPetsPlugin.register({
  async start(ctx) {
    await ctx.pet.speak('Hello!')
  },
})
```

Declare what the plugin uses:

```json
{ "name": "stretch-reminder", "version": "0.1.0", "permissions": ["pet:speak", "schedule"] }
```

Then ask `openpets_plugin_doctor` with that manifest and the entry file. It is a text check: it never runs plugin code and never contacts the app. The upstream test kit (`createTestHarness` from `@open-pets/plugin-sdk/testing`) remains the way to run a plugin without the app, and a static report is not a substitute for it.

## Limits

- The doctor only covers the `ctx` methods listed in its permission table; other calls come back as `note` rows to confirm against the declarations.
- Manifest checks cover the fields the SDK documents; app-specific manifest sections are not validated.
- No permission is granted by this package: nothing here can make the OpenPets app enable a plugin.

## License

MIT, as upstream. See `LICENSE`.
