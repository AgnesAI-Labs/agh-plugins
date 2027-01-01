// SDK4 (OpenPets v5) contract facts. Every list mirrors an exported union or an
// interface in the package's declarations (`src/index.ts`, `src/companion.ts`),
// and every permission row is the gate the shipped test kit applies
// (`src/testing.ts`, `src/testing-companion.ts`). The declarations are the
// authority; this module only makes them queryable without TypeScript tooling.

export const SDK_VERSION = '5.0.0'

/** `OpenPetsPermission` members, in declaration order. */
export const PERMISSIONS = [
  'pet:speak',
  'pet:reaction',
  'pet:move',
  'schedule',
  'storage',
  'status',
  'commands',
  'network',
  'pet:interact',
  'pet:pin',
  'pet:animate',
  'pet:speak:dynamic',
  'pet:drop',
  'pets:read',
  'pets:manage',
  'audio',
  'events',
  'ui:toast',
  'ui:panel',
  'ui:delivery',
  'ui:session',
  'notify',
  'bus',
  'ai',
  'secrets',
  'voice:speak',
  'voice:listen',
  'auth',
  'files',
  'system:openExternal',
  'system:metrics',
  'clipboard',
  'network:write',
  'network:local',
]

/** Permissions the SDK marks deprecated. */
export const DEPRECATED_PERMISSIONS = {
  'pet:speak:dynamic': 'Long-form bubbles are enabled with `dynamic: true`; only `pet:speak` is checked.',
}

/** `OpenPetsContext` members. */
export const CONTEXT_NAMESPACES = [
  'pets',
  'pet',
  'ui',
  'audio',
  'events',
  'assets',
  'bus',
  'schedule',
  'storage',
  'config',
  'net',
  'notify',
  'ai',
  'secrets',
  'voice',
  'auth',
  'files',
  'system',
  'commands',
  'status',
  'assistant',
  'http',
  'log',
  't',
  'locale',
]

/** Namespaces that need no permission, per `OpenPetsContext` docs. */
export const ALWAYS_AVAILABLE = ['config', 'log', 'assets', 'system.info', 't', 'locale']

/**
 * Which permission each `ctx.<namespace>.<method>` call needs, transcribed from
 * the `Requires ...` notes on the interfaces. `null` means "no permission
 * stated in the contract"; a missing entry means the method is not covered by
 * this table and the checker reports it as unknown instead of guessing.
 */
export const METHOD_PERMISSIONS = {
  // OpenPetsPetHandle (ctx.pet and ctx.pets.default) plus CompanionPresentationApi.
  'pet.speak': 'pet:speak',
  'pet.setScale': 'pet:animate',
  'pet.cancelMove': 'pet:move',
  'pet.moveBy': 'pet:move',
  'pet.wander': 'pet:move',
  'pet.moveToHome': 'pet:move',
  'pet.moveTo': 'pet:move',
  'pet.setAutomaticMovement': 'pet:move',
  'pet.followCursor': 'pet:move',
  'pet.physics': 'pet:move',
  'pet.onTick': 'events',
  'pet.getState': 'pets:read',
  'pet.show': 'pets:manage',
  'pet.hide': 'pets:manage',
  'pet.capabilities': 'pets:read',
  'pet.perform': 'pet:reaction',
  'pet.holdState': 'pet:reaction',
  // OpenPetsPetsApi. `default` is a property, not a method.
  'pets.list': 'pets:read',
  'pets.get': null,
  'pets.onChange': 'pets:read',
  // OpenPetsUiApi.
  'ui.bubble': 'pet:speak',
  'ui.alert': 'pet:speak',
  'ui.toast': 'ui:toast',
  'ui.panel': 'ui:panel',
  'ui.delivery': 'ui:delivery',
  'ui.session': 'ui:session',
  'ui.menu.setItems': 'commands',
  'ui.menu.onSelect': 'commands',
  'ui.overview.set': null,
  'ui.overview.clear': null,
  'ui.overview.onAction': null,
  // Audio, events, bus.
  'audio.play': 'audio',
  'audio.importUserSound': ['audio', 'files'],
  'audio.forgetUserSound': 'audio',
  'audio.stop': 'audio',
  'events.on': 'events',
  'bus.publish': 'bus',
  'bus.subscribe': 'bus',
  // Scheduling.
  'schedule.once': 'schedule',
  'schedule.every': 'schedule',
  'schedule.daily': 'schedule',
  'schedule.cron': 'schedule',
  'schedule.at': 'schedule',
  'schedule.list': 'schedule',
  'schedule.cancel': 'schedule',
  'schedule.cancelAll': 'schedule',
  // State.
  'storage.get': 'storage',
  'storage.set': 'storage',
  'storage.delete': 'storage',
  'storage.keys': 'storage',
  'storage.subscribe': 'storage',
  'config.get': null,
  'config.onChange': null,
  // Network.
  'net.fetch': 'network',
  'net.stream': 'network',
  'http.fetch': 'network',
  'notify.notify': 'notify',
  // Assistant, secrets, voice, auth, files, system.
  'ai.available': 'ai',
  'ai.complete': 'ai',
  'ai.stream': 'ai',
  'assistant.registerCapability': null,
  'assistant.unregisterCapability': null,
  'secrets.get': 'secrets',
  'secrets.set': 'secrets',
  'secrets.delete': 'secrets',
  'secrets.has': 'secrets',
  'voice.speak': 'voice:speak',
  'voice.listen': 'voice:listen',
  'auth.oauth': 'auth',
  'auth.refresh': 'auth',
  'auth.signOut': 'auth',
  'files.pick': 'files',
  'files.save': 'files',
  'system.info': null,
  'system.metrics': 'system:metrics',
  'system.openExternal': 'system:openExternal',
  'system.readClipboardText': 'clipboard',
  'system.writeClipboardText': 'clipboard',
  // Commands, status, log, translation.
  'commands.register': 'commands',
  'commands.unregister': 'commands',
  'status.set': 'status',
  'status.clear': 'status',
  'log.debug': null,
  'log.info': null,
  'log.warn': null,
  'log.error': null,
}

/**
 * Extra permissions the contract adds on top of {@link METHOD_PERMISSIONS}.
 * `test` is a RegExp over the text that follows the call name; the checker only
 * reports these when it can see the shape in the source, and lists them as
 * conditional in the reference either way.
 */
export const METHOD_CONDITIONS = [
  {
    method: 'pet.speak',
    permission: 'pet:interact',
    when: /actions\s*:|input\s*:/,
    note: 'A bubble with buttons or an input also needs `pet:interact`.',
  },
  {
    method: 'pet.speak',
    permission: 'pet:pin',
    when: /\bpin\s*:\s*true\b/,
    note: 'The pinned slot needs `pet:pin`.',
  },
  {
    method: 'ui.bubble',
    permission: 'pet:interact',
    when: /actions\s*:|input\s*:/,
    note: 'A bubble with buttons or an input also needs `pet:interact`.',
  },
  {
    method: 'ui.bubble',
    permission: 'pet:pin',
    when: /\bpin\s*:\s*true\b/,
    note: 'The pinned slot needs `pet:pin`.',
  },
  {
    method: 'ui.alert',
    permission: 'audio',
    when: /\bsound\s*:/,
    note: 'An alert with a sound also needs `audio`.',
  },
  {
    method: 'ui.alert',
    permission: 'notify',
    when: /\bnotify\s*:/,
    note: 'An alert that also notifies needs `notify`.',
  },
  {
    method: 'ui.alert',
    permission: 'pet:interact',
    when: /actions\s*:|input\s*:/,
    note: 'An alert is a bubble with buttons or an input, so it also needs `pet:interact`.',
  },
  {
    method: 'ui.alert',
    permission: 'pet:pin',
    when: /\bpin\s*:\s*true\b/,
    note: 'An alert that uses the pinned slot also needs `pet:pin`.',
  },
  {
    method: 'events.on',
    permission: 'pet:drop',
    when: /['"]pet:drop['"]/,
    note: 'Subscribing to `pet:drop` also needs `pet:drop`.',
  },
  {
    method: 'net.fetch',
    permission: 'network:write',
    when: /method\s*:\s*['"](?!GET['"])[A-Za-z]+['"]/,
    note: 'A non-GET request also needs `network:write`.',
  },
  {
    method: 'net.stream',
    permission: 'network:write',
    when: /method\s*:\s*['"](?!GET['"])[A-Za-z]+['"]/,
    note: 'A non-GET request also needs `network:write`.',
  },
]

/** `OpenPetsConfigFieldType` members. */
export const CONFIG_FIELD_TYPES = ['text', 'textarea', 'number', 'boolean', 'select', 'time', 'date', 'list', 'multiSelect', 'sound']

/** `OpenPetsCommandFormField.type` members (note the lowercase `multiselect`). */
export const COMMAND_FIELD_TYPES = ['text', 'textarea', 'number', 'boolean', 'select', 'multiselect', 'time', 'date', 'list']

export const STATUS_TONES = ['info', 'success', 'warning', 'error']

export const BUBBLE_DISMISS_ON = ['timeout', 'click', 'petClick', 'action', 'outsideClick']

export const BUBBLE_DISMISS_REASONS = ['timeout', 'click', 'replaced', 'manual', 'unpinned']

export const BUBBLE_PRIORITIES = ['low', 'normal', 'high', 'urgent']

export const ACTION_STYLES = ['default', 'primary', 'danger']

export const DELIVERY_DISMISS_REASONS = ['click', 'manual', 'expired', 'plugin-stopped']

export const EVENT_NAMES = [
  'pet:clicked',
  'pet:doubleClicked',
  'pet:dragStart',
  'pet:dragEnd',
  'pet:hover',
  'pet:drop',
  'idle:enter',
  'idle:exit',
  'agent:activity',
  'config:changed',
  'screen:locked',
  'screen:unlocked',
  'power:battery-low',
  'power:charging',
  'display:changed',
  'online',
  'offline',
  'day:partChanged',
]

export const HOST_SOUNDS = ['chime', 'pop', 'nom', 'alert', 'level-up']

export const COMPANION_STATES = ['idle', 'listening', 'processing', 'speaking', 'resting', 'focusing']

export const COMPANION_CORE_ACTIONS = ['greet', 'acknowledge', 'celebrate', 'error', 'eat', 'petted']

export const COMPANION_ACTION_STATUSES = ['completed', 'cancelled', 'unsupported', 'expired', 'failed']

export const OAUTH_PROVIDERS = ['google', 'spotify']

export const ASSET_KINDS = ['icon', 'image', 'svg', 'sprite', 'sound']

/** Id shapes the contract states in its doc comments. */
export const ID_SHAPES = {
  bubbleAction: { pattern: '^[A-Za-z0-9._:-]{1,64}$', note: 'Bubble action ids: 1-64 chars from [A-Za-z0-9._:-].' },
  command: { pattern: '^[A-Za-z0-9._:-]{1,64}$', note: 'Command ids: 1-64 chars from [A-Za-z0-9._:-].' },
  delivery: { pattern: '^[A-Za-z0-9._:-]{1,96}$', note: 'Delivery keys: 1-96 chars from [A-Za-z0-9._:-].' },
  assistantCapability: { pattern: '^[A-Za-z0-9._:-]{1,64}$', note: 'Assistant capability ids: 1-64 chars from [A-Za-z0-9._:-].' },
  companionAction: { pattern: '^pet:[a-z0-9][a-z0-9_-]{0,63}:[a-z0-9][a-z0-9_-]{0,31}$', note: 'Package-local companion actions keep the `pet:<package>:<action>` form; `isCompanionActionId` validates it.' },
}

export const TOPICS = {
  permissions: {
    title: 'Permissions',
    lines: [
      `\`OpenPetsPermission\` (${PERMISSIONS.length} members): ${PERMISSIONS.map((p) => `\`${p}\``).join(', ')}.`,
      'A manifest lists them in its `permissions` array; a namespace only works after its permission is approved.',
      `Always available without a permission: ${ALWAYS_AVAILABLE.map((p) => `\`${p}\``).join(', ')}.`,
      `Deprecated: ${Object.entries(DEPRECATED_PERMISSIONS).map(([k, v]) => `\`${k}\` — ${v}`).join('; ')}.`,
    ],
  },
  namespaces: {
    title: 'Context namespaces',
    lines: [
      `\`OpenPetsContext\` exposes: ${CONTEXT_NAMESPACES.map((n) => `\`${n}\``).join(', ')}.`,
      '`ctx.pet` is an alias for `ctx.pets.default`; `ctx.pets.get(companionId)` returns a full handle for one companion; `ctx.http` is the GET-only v2 alias of `ctx.net`.',
      '`assets` resolves manifest-declared assets to opaque refs; plugins never pass raw bytes or markup.',
      'Use the tool `openpets_sdk_reference` with `topic: "permission-map"` for the per-method permission table.',
    ],
  },
  'permission-map': {
    title: 'ctx method → permission',
    lines: Object.entries(METHOD_PERMISSIONS).map(([method, permission]) => {
      const base =
        permission === null
          ? `\`ctx.${method}\` — no permission`
          : `\`ctx.${method}\` — ${[permission].flat().map((item) => `\`${item}\``).join(' + ')}`
      const extra = METHOD_CONDITIONS.filter((entry) => entry.method === method).map((entry) => entry.note)
      return extra.length === 0 ? base : `${base} (${extra.join(' ')})`
    }),
  },
  bubbles: {
    title: 'Bubbles',
    lines: [
      '`ctx.ui.bubble(spec)` requires `pet:speak`; buttons and inputs require `pet:interact`; `pin` requires `pet:pin`.',
      `Dismiss-on values: ${BUBBLE_DISMISS_ON.map((v) => `\`${v}\``).join(', ')}. Dismiss reasons: ${BUBBLE_DISMISS_REASONS.map((v) => `\`${v}\``).join(', ')}.`,
      `Priorities: ${BUBBLE_PRIORITIES.map((v) => `\`${v}\``).join(', ')}; action styles: ${ACTION_STYLES.map((v) => `\`${v}\``).join(', ')}.`,
      'Body media is icon-only; use `indicator` when the message also needs an icon. Long-form text uses `dynamic: true` and stays under 2,000 characters.',
      'The host renders; a plugin never sends HTML or live DOM across the boundary.',
    ],
  },
  commands: {
    title: 'Commands and menus',
    lines: [
      '`ctx.commands.register(command, handler)` requires `commands`; ids are 1-64 chars of `[A-Za-z0-9._:-]`.',
      `Form field types: ${COMMAND_FIELD_TYPES.map((v) => `\`${v}\``).join(', ')} (lowercase \`multiselect\`).`,
      '`placement` is `"top"` or `"submenu"` (default `"submenu"`); the host waits 1s-5min for a handler, default 5s.',
      '`ctx.ui.menu` is the fully dynamic context-menu section and also requires `commands`.',
    ],
  },
  schedule: {
    title: 'Schedules',
    lines: [
      'Requires `schedule`. Methods: `once(id, delayMs)`, `every(id, intervalMs)`, `daily(id, "HH:mm" | { time, days })`, `cron(id, "m h dom mon dow")`, `at(id, isoTimestamp)`, plus `list`, `cancel`, `cancelAll`.',
      'Weekdays are 0-6 with Sunday = 0; schedules are wall-clock aware and re-arm after sleep/wake.',
      'The host tears down this plugin\'s schedules when it stops, so `stop()` rarely needs to cancel them.',
    ],
  },
  events: {
    title: 'Events and bus',
    lines: [
      `\`ctx.events.on(name, handler)\` requires \`events\`. Curated names: ${EVENT_NAMES.map((v) => `\`${v}\``).join(', ')}.`,
      '`ctx.bus.publish` / `ctx.bus.subscribe` carry plugin-to-plugin topics and require `bus`.',
    ],
  },
  assets: {
    title: 'Assets, audio, status',
    lines: [
      `Asset refs come from \`ctx.assets.icon|image|svg|sprite|sound(name)\`; kinds are ${ASSET_KINDS.map((v) => `\`${v}\``).join(', ')}.`,
      '`ctx.audio.play` accepts a named host sound (' + HOST_SOUNDS.map((v) => '`' + v + '`').join(', ') + '), a bundled sound ref, or a user-imported `{ kind: "user-sound" }` ref; it requires `audio`.',
      '`ctx.status.set` requires `status`; tones are ' + STATUS_TONES.map((v) => '`' + v + '`').join(', ') + '. `ctx.log.*` is always available.',
    ],
  },
  companion: {
    title: 'Companion semantics',
    lines: [
      `States: ${COMPANION_STATES.map((v) => `\`${v}\``).join(', ')}.`,
      `Core actions: ${COMPANION_CORE_ACTIONS.map((v) => `\`${v}\``).join(', ')}.`,
      `Action results are ${COMPANION_ACTION_STATUSES.map((v) => `\`${v}\``).join(', ')}.`,
      `A package-local action is \`${ID_SHAPES.companionAction.pattern}\`, validated by \`isCompanionActionId\`.`,
      '`capabilities()` needs `pets:read`; `perform()` and `holdState()` need `pet:reaction`.',
    ],
  },
  config: {
    title: 'Config and ids',
    lines: [
      `\`configSchema\` field types: ${CONFIG_FIELD_TYPES.map((v) => `\`${v}\``).join(', ')}.`,
      'Translate composed runtime strings with `ctx.t(key, vars)`; static manifest strings use the `$t:key` reference form.',
      ...Object.values(ID_SHAPES).map((v) => v.note),
    ],
  },
  testing: {
    title: 'Test kit',
    lines: [
      '`createTestHarness(register, { permissions, config })` builds a mocked context with fake time, then `await h.start()`, `await h.clock.advance("90m")`, `h.expectSpoke(/stretch/i)`.',
      'Recorded effects cover bubbles, alerts, deliveries, commands, schedules, storage, network/AI calls, sounds, panels and pet actions.',
      'Harness helpers: `emit`, `runCommand`, `fireBubbleAction`, `dismissDelivery`, and the `expect*` assertions. No Electron, no network, no real timers.',
    ],
  },
}

export function topicNames() {
  return Object.keys(TOPICS)
}

export function renderTopic(topic) {
  const entry = TOPICS[topic]
  if (!entry) return null
  return [`## ${entry.title}`, '', ...entry.lines.map((line) => `- ${line}`)].join('\n')
}

export function renderIndex() {
  return [
    '## OpenPets SDK4 reference topics',
    '',
    ...topicNames().map((name) => `- \`${name}\` — ${TOPICS[name].title}`),
    '',
    `Package version ${SDK_VERSION}; declarations for SDK4 (npm major 5).`,
  ].join('\n')
}
