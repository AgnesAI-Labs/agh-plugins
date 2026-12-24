/**
 * Configuration for the notification plugin.
 *
 * The upstream package kept its defaults in a patch layer and repeated them in
 * the host entry, because a profile patch replaced the whole `config` object.
 * AGH plugins receive a plain config object and have no patch layer, so the
 * defaults live here once and every reader goes through `normalizeSettings`.
 *
 * The durable copy is a JSON settings file under the AGH home directory. It is
 * written atomically (temporary file + rename) so a crash never leaves a
 * half-written settings document behind, and it is read on every call so a
 * hand edit takes effect without a restart.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Directory this plugin owns inside the AGH home directory. */
export const STATE_DIR_NAME = "agh-notify-me";

/** Settings document inside {@link STATE_DIR_NAME}. */
export const SETTINGS_FILE = "settings.json";

/** Recent deliveries, so a user can see what was actually sent. */
export const HISTORY_FILE = "deliveries.json";

/** Longest title or body accepted, characters. */
export const MAX_TEXT = 4000;

export const DEFAULTS = Object.freeze({
  enabled: true,
  turnEnd: true,
  approval: true,
  titlePrefix: "AGH",
  throttleMs: 15000,
  historyLimit: 50,
  sound: true,
  urgency: "normal",
  relay: {
    target: "",
    credentialsFile: "",
    headers: {},
    bodyTemplate: "",
    timeoutMs: 10000,
    type: "info",
  },
});

/**
 * @returns the AGH home directory this process was started with.
 */
export function aghHome() {
  const explicit = typeof process.env.AGH_HOME === "string" ? process.env.AGH_HOME.trim() : "";
  return explicit.length > 0 ? explicit : join(homedir(), ".agh");
}

/**
 * @param name - file name inside {@link STATE_DIR_NAME}.
 * @returns its absolute path.
 */
export function stateFile(name) {
  return join(aghHome(), STATE_DIR_NAME, name);
}

/**
 * @param value - any value.
 * @returns it as a plain object, or an empty object for arrays and scalars.
 */
export function section(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/**
 * @param value - candidate number.
 * @param fallback - value used when the candidate is not a finite number.
 * @param min - lowest accepted value.
 * @param max - highest accepted value.
 * @returns the clamped number.
 */
export function number(value, fallback, min, max) {
  const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

/**
 * @param value - candidate string.
 * @param fallback - value used when the candidate is empty.
 * @returns the trimmed string.
 */
export function text(value, fallback = "") {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

/**
 * Read the settings file.
 *
 * A missing file is not a failure: a fresh install runs on the defaults. A file
 * that exists but cannot be parsed is reported through `problem` so the status
 * tool can show it instead of silently pretending the defaults were configured.
 * @param {string} [path] - settings path; defaults to the AGH home location.
 * @returns {{ settings: object, problem: string|null }}
 */
export function readSettings(path = stateFile(SETTINGS_FILE)) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return { settings: normalizeSettings(), problem: null };
    return { settings: normalizeSettings(), problem: `settings-unreadable: ${error?.message ?? String(error)}` };
  }
  try {
    return { settings: normalizeSettings(JSON.parse(raw)), problem: null };
  } catch (error) {
    return { settings: normalizeSettings(), problem: `settings-invalid-json: ${error?.message ?? String(error)}` };
  }
}

/**
 * Write the settings file atomically and return the normalized result.
 * @param {object} patch - settings fields to merge over the current document.
 * @returns {{ settings: object, path: string }}
 */
export function writeSettings(patch, path = stateFile(SETTINGS_FILE)) {
  const current = readSettings(path).settings;
  const merged = normalizeSettings(merge(current, section(patch)));
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
  return { settings: merged, path };
}

/**
 * Merge one level of objects, keeping nested relay fields addressable.
 * @param base - current values.
 * @param patch - values to apply.
 * @returns the merged object.
 */
function merge(base, patch) {
  const result = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (section(value) === value && Object.keys(value).length > 0) {
      const previous = section(base[key]);
      // `headers: {}` is a deliberate reset, not a no-op merge.
      result[key] = Object.keys(value).length === 0 ? {} : { ...previous, ...value };
      continue;
    }
    result[key] = value;
  }
  return result;
}

/**
 * Clamp and shape a settings object, dropping unknown fields.
 * @param {object} [input] - raw settings.
 * @returns the normalized document.
 */
export function normalizeSettings(input = {}) {
  const raw = section(input);
  const relayRaw = section(raw.relay);
  const headers = {};
  for (const [name, value] of Object.entries(section(relayRaw.headers))) {
    if (/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/.test(name) && typeof value === "string") headers[name] = value;
  }
  return {
    enabled: raw.enabled !== false,
    turnEnd: raw.turnEnd !== false,
    approval: raw.approval !== false,
    titlePrefix: text(raw.titlePrefix, DEFAULTS.titlePrefix).slice(0, 40),
    throttleMs: number(raw.throttleMs, DEFAULTS.throttleMs, 0, 600000),
    historyLimit: number(raw.historyLimit, DEFAULTS.historyLimit, 0, 500),
    sound: raw.sound !== false,
    urgency: ["low", "normal", "critical"].includes(raw.urgency) ? raw.urgency : DEFAULTS.urgency,
    relay: {
      target: text(relayRaw.target, ""),
      credentialsFile: text(relayRaw.credentialsFile, ""),
      headers,
      bodyTemplate: text(relayRaw.bodyTemplate, ""),
      timeoutMs: number(relayRaw.timeoutMs, DEFAULTS.relay.timeoutMs, 1000, 60000),
      type: text(relayRaw.type, DEFAULTS.relay.type).slice(0, 32),
    },
  };
}
