// AGH community plugin: notify me.
//
// Upstream was a web-client plugin: the page raised its own Notification, a
// host half served loopback routes for the window-focus click and for a
// server-side relay, and a native helper added macOS / Windows channels. AGH
// has no plugin-owned web server route and no page injection point, so the port
// keeps everything that survives a host boundary and drops what does not:
//
//   tools   notify_me_status      platform, channel availability, relay config
//           notify_me_send        one notification, per-channel outcome
//           notify_me_relay_probe one authenticated POST to the gateway
//           notify_me_configure   persisted settings (atomic JSON write)
//           notify_me_history     recent deliveries and what each channel said
//   hooks   turn_end, approval_request  the upstream "needs you" / "reply
//           finished" alerts, throttled per session, never throwing
//   skills  notify-me            configuration and gateway conventions
//
// Gone by design: the focus-window click, the page presence lease and the
// approval buttons inside the toast (all of them need host UI the plugin cannot
// reach). Every remaining channel answers readable text when unconfigured, so
// an unreachable gateway is a message, not a failed activation.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULTS,
  SETTINGS_FILE,
  aghHome,
  normalizeSettings,
  readSettings,
  stateFile,
  writeSettings,
} from "./lib/config.mjs";
import { channelAvailability, localChannel, notifyLocal } from "./lib/native.mjs";
import { parseTarget, relayNote, templateProblem } from "./lib/relay.mjs";
import { describeDelivery, deliver, readHistory } from "./lib/dispatch.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const Kind = Symbol.for("TypeBox.Kind");
const Optional = Symbol.for("TypeBox.Optional");

/** Version reported by the status tool. */
export const VERSION = "1.28.17";

/** Longest body a tool sends, characters. */
const MAX_BODY = 4000;

/** Throttle table ceiling; one entry per session id. */
const THROTTLE_ENTRIES = 256;

const str = (description, options = {}) => ({ [Kind]: "String", type: "string", description, ...options });
const optional = (schema) => ({ ...schema, [Optional]: "Optional" });
const bool = (description) => optional({ [Kind]: "Boolean", type: "boolean", description });
const enumOf = (description, values) => optional({ [Kind]: "String", type: "string", enum: values, description });
const objectSchema = (properties, options = {}) => ({
  [Kind]: "Object",
  type: "object",
  properties,
  additionalProperties: false,
  ...options,
});

const statusParameters = objectSchema({
  historyLimit: optional({ [Kind]: "Integer", type: "integer", minimum: 0, maximum: 50, description: "How many recent deliveries to include. Defaults to 5." }),
});

const sendParameters = objectSchema(
  {
    title: str("Notification title. Defaults to the configured title prefix."),
    body: optional(str("Notification body text.", { maxLength: MAX_BODY })),
    channel: enumOf("Delivery channel. auto uses the local notifier and the relay when one is configured.", ["auto", "local", "relay", "both"]),
    urgency: enumOf("Urgency passed to channels that understand it.", ["low", "normal", "critical"]),
    sound: bool("Ask the platform notifier for its alert sound."),
    event: optional(str("Event label stored in the delivery log, for example done or approval.")),
    sessionId: optional(str("Session this alert belongs to; stored in the log and forwarded to the gateway.")),
  },
  { required: ["title"] },
);

const probeParameters = objectSchema({
  body: optional(str("Body of the probe notification. Defaults to a fixed test string.", { maxLength: 200 })),
});

const configureParameters = objectSchema({
  enabled: bool("Master switch for hook-driven alerts."),
  turnEnd: bool("Alert when a turn ends."),
  approval: bool("Alert when an approval is requested."),
  titlePrefix: optional(str("Prefix for hook-driven notification titles.", { maxLength: 40 })),
  throttleMs: optional({ [Kind]: "Integer", type: "integer", minimum: 0, maximum: 600000, description: "Minimum gap between hook alerts, milliseconds." }),
  historyLimit: optional({ [Kind]: "Integer", type: "integer", minimum: 0, maximum: 500, description: "Delivery log length." }),
  sound: bool("Default sound preference for the local notifier."),
  urgency: enumOf("Default urgency.", ["low", "normal", "critical"]),
  relayTarget: optional(str("Gateway URL that receives an authenticated JSON POST.")),
  relayCredentialsFile: optional(str("Path to the credential JSON file (user/password or authorization).")),
  relayBodyTemplate: optional(str("JSON template rendered with {{title}}, {{body}}, {{event}}, {{session}}, {{time}}, {{source}}, {{version}}.")),
  relayTimeoutMs: optional({ [Kind]: "Integer", type: "integer", minimum: 1000, maximum: 60000, description: "Gateway request timeout in milliseconds." }),
  relayHeaders: optional({ [Kind]: "Object", type: "object", additionalProperties: true, description: "Extra headers sent with every gateway request." }),
});

const historyParameters = objectSchema({
  limit: optional({ [Kind]: "Integer", type: "integer", minimum: 1, maximum: 100, description: "Entries to return, newest first. Defaults to 20." }),
});

const READ_LOCAL = { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false };
const WRITE_LOCAL = { isReadOnly: false, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false };
const SEND_REMOTE = { isReadOnly: false, isDestructive: false, isConcurrencySafe: true, isOpenWorld: true };

/**
 * @param value - tool text.
 * @param isError - whether the call failed.
 * @returns a tool result with a text content block.
 */
function reply(value, isError = false) {
  return isError ? { content: [{ type: "text", text: value }], isError: true } : { content: [{ type: "text", text: value }] };
}

/**
 * @param error - anything thrown.
 * @param tool - tool name used in the message.
 * @returns a failed tool result, never a throw.
 */
function failure(error, tool) {
  return reply(`${tool} failed: ${error instanceof Error ? error.message : String(error)}`, true);
}

/**
 * Read the settings file and the problem behind it, if any.
 * @returns {{ settings: object, problem: string|null, path: string }}
 */
function currentSettings() {
  const path = stateFile(SETTINGS_FILE);
  const { settings, problem } = readSettings(path);
  return { settings, problem, path };
}

/**
 * Render the settings as the compact block used by status and configure.
 * @param {object} settings - normalized settings.
 * @returns the lines.
 */
function settingsLines(settings) {
  const relayTarget = parseTarget(settings.relay.target);
  return [
    `enabled=${settings.enabled} turnEnd=${settings.turnEnd} approval=${settings.approval}`,
    `titlePrefix="${settings.titlePrefix}" throttleMs=${settings.throttleMs} sound=${settings.sound} urgency=${settings.urgency}`,
    `relay=${settings.relay.target.length === 0 ? "not configured" : relayTarget.ok ? relayTarget.url.origin + relayTarget.url.pathname : `invalid (${relayTarget.reason})`}`,
    `relayCredentials=${settings.relay.credentialsFile.length === 0 ? "none" : settings.relay.credentialsFile}`,
    `relayBodyTemplate=${settings.relay.bodyTemplate.length === 0 ? "apprise {title,body,type}" : templateProblem(settings.relay.bodyTemplate) ?? "ok"}`,
  ];
}

/**
 * Trim a value to a notification-sized string.
 * @param value - candidate text.
 * @param limit - maximum characters.
 * @returns the text, possibly cut.
 */
function clip(value, limit) {
  const raw = typeof value === "string" ? value.trim() : "";
  return raw.length > limit ? `${raw.slice(0, limit - 1)}…` : raw;
}

/**
 * Pull a session id out of a hook payload without assuming its exact shape.
 * @param payload - hook payload.
 * @returns the id, or "".
 */
function sessionIdOf(payload) {
  const candidates = [payload?.sessionId, payload?.session?.id, payload?.sessionKey];
  for (const candidate of candidates) if (typeof candidate === "string" && candidate.length > 0) return candidate;
  return "";
}

/**
 * Pull a readable reply excerpt out of a turn-end payload.
 * @param payload - hook payload.
 * @returns the excerpt, or "".
 */
function replyTextOf(payload) {
  const candidates = [payload?.lastReply, payload?.assistantText, payload?.summary, payload?.text];
  for (const candidate of candidates) if (typeof candidate === "string" && candidate.trim().length > 0) return clip(candidate, 300);
  return "";
}

/**
 * Build the hook handler shared by both events.
 * @param ctx - plugin context.
 * @param eventKey - `turnEnd` or `approval`.
 * @param label - event label used in titles and the log.
 * @param lastSent - throttle table.
 * @returns the hook function.
 */
function hookHandler(ctx, eventKey, label, lastSent) {
  return async (payload) => {
    try {
      const { settings } = currentSettings();
      if (!settings.enabled || !settings[eventKey]) return undefined;
      const sessionId = sessionIdOf(payload);
      const now = Date.now();
      const key = `${label}:${sessionId}`;
      const previous = lastSent.get(key) ?? 0;
      if (settings.throttleMs > 0 && now - previous < settings.throttleMs) return undefined;
      if (lastSent.size >= THROTTLE_ENTRIES) lastSent.clear();
      lastSent.set(key, now);

      const note = {
        title: `${settings.titlePrefix} ${label === "approval" ? "needs approval" : "turn finished"}`.trim(),
        body: label === "approval" ? clip(payload?.reason ?? payload?.toolName ?? "An approval is waiting.", 300) : replyTextOf(payload) || clip(payload?.reason, 300),
        subtitle: sessionId,
        event: label,
        sessionId,
        sound: settings.sound,
        urgency: label === "approval" ? "critical" : settings.urgency,
        time: new Date().toISOString(),
        source: "hook",
        version: VERSION,
      };
      const outcome = await deliver(note, settings, { channel: "auto" });
      if (!outcome.ok && outcome.results.every((result) => result.kind === "relay")) {
        ctx.logger?.warn?.(`notify-me: ${label} alert not delivered — ${describeDelivery(outcome)}`);
      }
    } catch (error) {
      // A notification is never worth failing the turn it describes.
      ctx.logger?.warn?.(`notify-me: ${label} hook failed: ${error?.message ?? String(error)}`);
    }
    return undefined;
  };
}

/**
 * Read the bundled skill body.
 * @returns the markdown text, or "" when the file was stripped from the pack.
 */
function skillBody() {
  try {
    return readFileSync(join(ROOT, "skills", "notify-me", "SKILL.md"), "utf8");
  } catch {
    return "";
  }
}

/** Plugin entry. */
export const main = {
  name: "notify-me",
  apply(ctx, config = {}) {
    const baseSettings = normalizeSettings(config);

    // Session ids seen recently, so a burst of turn ends cannot ring the
    // desktop once per second. Reset when the table passes its ceiling.
    const lastSent = new Map();

    ctx.tools.register({
      name: "notify_me_status",
      description:
        "Report the notification setup: platform channel, whether its notifier is installed, the persisted settings (turn-end / approval alerts, throttle, title prefix) and the last deliveries with what each channel answered. Read-only and local: it never contacts the gateway.",
      parameters: statusParameters,
      meta: READ_LOCAL,
      async execute(args = {}) {
        try {
          const { settings, problem, path } = currentSettings();
          const channel = localChannel();
          const availability = channelAvailability(channel);
          const limit = Math.min(50, Math.max(0, Number.isFinite(args?.historyLimit) ? Number(args.historyLimit) : 5));
          const history = readHistory(limit);
          const lines = [
            `notify-me ${VERSION}`,
            `platform=${process.platform} channel=${channel} available=${availability.available}${availability.reason ? ` reason=${availability.reason}` : ""}`,
            `settings=${path}${problem ? ` problem=${problem}` : ""}`,
            `home=${aghHome()}`,
            ...settingsLines(settings),
            ...(baseSettings.enabled !== settings.enabled ? [`config-object enabled=${baseSettings.enabled} (settings file wins)`] : []),
            history.length === 0 ? "recent deliveries: none" : `recent deliveries (${history.length}):`,
            ...history.map((entry) => {
              const channels = Array.isArray(entry.channels)
                ? entry.channels.map((row) => `${row.kind}:${row.ok ? "sent" : "failed"}`).join(", ")
                : "n/a";
              return `  ${entry.at} ${entry.event} "${entry.title}" — ${channels}`;
            }),
          ];
          return reply(lines.join("\n"));
        } catch (error) {
          return failure(error, "notify_me_status");
        }
      },
    });

    ctx.tools.register({
      name: "notify_me_send",
      description:
        "Send one notification now. auto delivers through the platform notifier and, when a gateway is configured, through the relay as well; local and relay force a single channel. Returns one outcome line per channel and appends the delivery to the log. Never throws: an unreachable gateway is reported as text.",
      parameters: sendParameters,
      meta: SEND_REMOTE,
      async execute(args = {}) {
        try {
          const { settings } = currentSettings();
          const title = clip(args?.title, 120) || settings.titlePrefix;
          const note = {
            title,
            body: clip(args?.body, MAX_BODY),
            subtitle: clip(args?.sessionId, 80),
            event: clip(args?.event, 40) || "manual",
            sessionId: clip(args?.sessionId, 200),
            urgency: args?.urgency ?? settings.urgency,
            sound: args?.sound ?? settings.sound,
            time: new Date().toISOString(),
            source: "tool",
            version: VERSION,
          };
          const outcome = await deliver(note, settings, { channel: args?.channel ?? "auto" });
          return reply(describeDelivery(outcome), !outcome.ok);
        } catch (error) {
          return failure(error, "notify_me_send");
        }
      },
    });

    ctx.tools.register({
      name: "notify_me_relay_probe",
      description:
        "POST one probe notification to the configured gateway with the same headers, credential file and body shape a real alert uses, and report the status code. Use it after editing the relay settings to tell an unreachable gateway from a rejected credential.",
      parameters: probeParameters,
      meta: SEND_REMOTE,
      async execute(args = {}) {
        try {
          const { settings } = currentSettings();
          if (settings.relay.target.length === 0) {
            return reply('relay is not configured — set relayTarget (for example "https://apprise.example/notify/apprise") with notify_me_configure', true);
          }
          const note = {
            title: `${settings.titlePrefix} relay probe`,
            body: clip(args?.body, 200) || "This is a delivery probe from the notify-me plugin.",
            event: "probe",
            time: new Date().toISOString(),
            source: "probe",
            version: VERSION,
          };
          const result = await relayNote(note, settings.relay);
          return reply(`relay ${result.ok ? "accepted" : "rejected"} — status=${result.status} detail=${result.detail}`, !result.ok);
        } catch (error) {
          return failure(error, "notify_me_relay_probe");
        }
      },
    });

    ctx.tools.register({
      name: "notify_me_configure",
      description:
        "Merge fields into the persisted settings file and report the result. Covers alert switches, throttle, title prefix, and the relay block (target, credential file, headers, body template, timeout). The file is written atomically with mode 0600; credentials themselves are never stored here, only the path to their file.",
      parameters: configureParameters,
      meta: WRITE_LOCAL,
      async execute(args = {}) {
        try {
          const patch = {};
          for (const key of ["enabled", "turnEnd", "approval", "titlePrefix", "throttleMs", "historyLimit", "sound", "urgency"]) {
            if (args?.[key] !== undefined) patch[key] = args[key];
          }
          const relay = {};
          if (args?.relayTarget !== undefined) relay.target = args.relayTarget;
          if (args?.relayCredentialsFile !== undefined) relay.credentialsFile = args.relayCredentialsFile;
          if (args?.relayBodyTemplate !== undefined) relay.bodyTemplate = args.relayBodyTemplate;
          if (args?.relayTimeoutMs !== undefined) relay.timeoutMs = args.relayTimeoutMs;
          if (args?.relayHeaders !== undefined) relay.headers = args.relayHeaders;
          if (Object.keys(relay).length > 0) patch.relay = relay;

          if (Object.keys(patch).length === 0) return reply("nothing to change — pass at least one field", true);
          const template = typeof relay.bodyTemplate === "string" ? relay.bodyTemplate.trim() : "";
          if (template.length > 0) {
            const problem = templateProblem(template);
            if (problem !== null) return reply(`relayBodyTemplate rejected: ${problem}`, true);
          }
          const { settings, path } = writeSettings(patch);
          return reply([`settings written to ${path}`, ...settingsLines(settings)].join("\n"));
        } catch (error) {
          return failure(error, "notify_me_configure");
        }
      },
    });

    ctx.tools.register({
      name: "notify_me_history",
      description:
        "Return the delivery log: when each notification was sent, its event label and title, and the outcome per channel. Newest first.",
      parameters: historyParameters,
      meta: READ_LOCAL,
      async execute(args = {}) {
        try {
          const limit = Math.min(100, Math.max(1, Number.isFinite(args?.limit) ? Number(args.limit) : 20));
          const entries = readHistory(limit);
          if (entries.length === 0) return reply("no deliveries recorded yet");
          return reply(JSON.stringify(entries, null, 2));
        } catch (error) {
          return failure(error, "notify_me_history");
        }
      },
    });

    // Hook-driven alerts. Both are observe hooks: they return nothing and are
    // registered defensively, because a host build without the hook surface
    // must still load the tools.
    const registerHook = (event, handler) => {
      const port = ctx.hooks?.register;
      if (typeof port !== "function") return false;
      try {
        port.call(ctx.hooks, event, handler);
        return true;
      } catch (error) {
        ctx.logger?.warn?.(`notify-me: could not register ${event} hook: ${error?.message ?? String(error)}`);
        return false;
      }
    };
    registerHook("turn_end", hookHandler(ctx, "turnEnd", "done", lastSent));
    registerHook("approval_request", hookHandler(ctx, "approval", "approval", lastSent));

    const body = skillBody();
    if (body.length > 0) {
      try {
        ctx.skills.register({
          name: "notify-me",
          description:
            "Configure desktop and push notifications for AGH: platform channels, the gateway relay with its credential file and body template, and how to verify a delivery.",
          body,
        });
      } catch (error) {
        ctx.logger?.warn?.(`notify-me: could not register skill: ${error?.message ?? String(error)}`);
      }
    }

    ctx.logger?.info?.(
      `notify-me ${VERSION}: ${channelAvailability().available ? "local channel ready" : "no local channel"} · ${baseSettings.relay.target ? "relay configured" : "relay not configured"}`,
    );
  },
};

export default main;
