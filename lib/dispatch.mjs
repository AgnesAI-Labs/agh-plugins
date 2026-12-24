/**
 * Delivery: pick the channels, send the note, keep a log.
 *
 * One alert may leave through two channels — the platform notifier and the push
 * gateway — and they fail independently, so a delivery answers per channel and
 * the caller reports every outcome instead of a single success flag. The log is
 * the only durable trace the plugin leaves: it says what was sent, when, and
 * what each channel answered, which is what a user needs after a missed alert.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { HISTORY_FILE, stateFile } from "./config.mjs";
import { localChannel, notifyLocal } from "./native.mjs";
import { relayNote } from "./relay.mjs";

/** Channels a caller may ask for. */
export const CHANNELS = ["auto", "local", "relay", "both"];

/** Entries kept even when the configured limit is smaller. */
const HARD_HISTORY_CAP = 200;

/**
 * @param value - requested channel.
 * @returns one of {@link CHANNELS}; `auto` for anything unknown.
 */
export function normalizeChannel(value) {
  return CHANNELS.includes(value) ? value : "auto";
}

/**
 * Resolve the channels that will actually run.
 * @param {string} requested - normalized channel request.
 * @param {object} settings - normalized settings.
 * @returns {{ local: boolean, relay: boolean }}
 */
export function planChannels(requested, settings) {
  const relayConfigured = typeof settings?.relay?.target === "string" && settings.relay.target.length > 0;
  if (requested === "local") return { local: true, relay: false };
  if (requested === "relay") return { local: false, relay: true };
  if (requested === "both") return { local: true, relay: true };
  return { local: true, relay: relayConfigured };
}

/**
 * Read the delivery log.
 * @param {number} limit - maximum entries, newest first.
 * @returns {object[]} the entries.
 */
export function readHistory(limit = 20) {
  let raw;
  try {
    raw = readFileSync(stateFile(HISTORY_FILE), "utf8");
  } catch {
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.entries) ? parsed.entries : [];
    return list.slice(0, Math.max(0, limit));
  } catch {
    return [];
  }
}

/**
 * Append one entry to the delivery log, atomically.
 * @param {object} entry - what was sent and what each channel answered.
 * @param {number} limit - entries to keep.
 */
export function appendHistory(entry, limit = 50) {
  const cap = Math.min(HARD_HISTORY_CAP, Math.max(1, limit));
  const path = stateFile(HISTORY_FILE);
  const next = [entry, ...readHistory(cap)].slice(0, cap);
  try {
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  } catch {
    // A full or read-only home directory must not turn an alert into a failure;
    // the delivery itself already happened.
  }
}

/**
 * Send one note through the planned channels.
 * @param {object} note - `{ title, body, subtitle, event, sessionId, source, urgency, sound, time }`.
 * @param {object} settings - normalized settings.
 * @param {object} [options] - `{ channel }`.
 * @returns {Promise<{ ok: boolean, results: object[], channel: string }>}
 */
export async function deliver(note, settings, { channel = "auto" } = {}) {
  const requested = normalizeChannel(channel);
  const plan = planChannels(requested, settings);
  const results = [];

  if (plan.local) {
    const local = await notifyLocal(note, localChannel());
    results.push({ ...local, kind: "local" });
  }
  if (plan.relay) {
    const relayed = await relayNote(note, settings?.relay ?? {});
    results.push({ ...relayed, kind: "relay" });
  }
  if (results.length === 0) {
    results.push({ ok: false, kind: "none", channel: "none", detail: "no-channel-selected" });
  }

  const entry = {
    at: new Date().toISOString(),
    event: typeof note?.event === "string" ? note.event : "manual",
    title: typeof note?.title === "string" ? note.title : "",
    sessionId: typeof note?.sessionId === "string" ? note.sessionId : "",
    channels: results.map((result) => ({ kind: result.kind, channel: result.channel, ok: result.ok, detail: result.detail })),
  };
  appendHistory(entry, settings?.historyLimit ?? 50);

  return { ok: results.some((result) => result.ok), results, channel: requested };
}

/**
 * Format a delivery result as the one line a tool reply leads with.
 * @param {object} delivery - result of {@link deliver}.
 * @returns the summary line.
 */
export function describeDelivery(delivery) {
  const parts = delivery.results.map((result) => `${result.kind}:${result.ok ? "sent" : "failed"} (${result.channel}: ${result.detail})`);
  return `${delivery.ok ? "delivered" : "not delivered"} — ${parts.join("; ")}`;
}

/**
 * @param {object[]} results - channel results.
 * @returns whether any channel accepted the note.
 */
export function anySent(results) {
  return Array.isArray(results) && results.some((result) => result.ok === true);
}

/**
 * @returns the raw delivery log text, for a status reply.
 */
export function historyPath() {
  return stateFile(HISTORY_FILE);
}
