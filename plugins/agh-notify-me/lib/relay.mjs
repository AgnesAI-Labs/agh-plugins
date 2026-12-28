/**
 * Forward one notification to an authenticated push gateway.
 *
 * The upstream relay lived on the host's web server so the browser could reach
 * a gateway that refuses cross-origin credentialed requests. Nothing about that
 * applies inside a plugin process: the host itself performs the request, so the
 * credential never leaves the machine and CORS never enters the picture.
 *
 * Wire shape, kept from upstream: a JSON POST of `{ title, body, type }` — the
 * Apprise `notify` schema — or the operator's own JSON template when the
 * gateway speaks another schema. Credentials stay in a separate file, read on
 * each delivery so a rotated password takes effect without a restart.
 */

import { readFile } from "node:fs/promises";

/** Longest upstream response quoted back for diagnostics. */
const UPSTREAM_BODY_LIMIT = 500;

/** Longest accepted template, bytes. */
const MAX_TEMPLATE_BYTES = 16 * 1024;

/** Longest rendered body accepted, bytes. */
const MAX_RENDERED_BYTES = 256 * 1024;

/** Placeholder values a template is dry-run with. */
const TEMPLATE_PROBE = Object.freeze({
  title: "x",
  body: "x",
  text: "x",
  event: "x",
  time: "x",
  sessionId: "x",
  source: "x",
  version: "x",
});

/**
 * @param {string} value - candidate target.
 * @returns `{ ok, url, reason }`; only absolute http(s) URLs are accepted.
 */
export function parseTarget(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (raw.length === 0) return { ok: false, url: null, reason: "relay-target-missing" };
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, url: null, reason: "relay-target-invalid" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, url: null, reason: "relay-target-not-http" };
  }
  return { ok: true, url, reason: null };
}

/**
 * Escape one placeholder value so it sits safely inside a JSON string literal.
 * @param {unknown} value - placeholder value.
 * @returns the escaped text without surrounding quotes.
 */
function escapeJsonValue(value) {
  return JSON.stringify(value === undefined || value === null ? "" : String(value)).slice(1, -1);
}

/**
 * Render a template with the note's fields.
 * @param {string} template - JSON template.
 * @param {object} note - the note being delivered.
 * @returns the rendered JSON text.
 */
export function renderTemplate(template, note) {
  return template.replace(
    /\{\{\s*(title|body|text|event|time|session|source|version)\s*\}\}/g,
    (_match, key) => escapeJsonValue(key === "session" ? note?.sessionId : note?.[key]),
  );
}

/**
 * @param {string} template - configured template; empty means "not configured".
 * @returns `null` when usable, otherwise the failure reason.
 */
export function templateProblem(template) {
  if (typeof template !== "string" || template.trim().length === 0) return null;
  if (Buffer.byteLength(template, "utf8") > MAX_TEMPLATE_BYTES) return "body-template-too-large";
  let parsed;
  try {
    parsed = JSON.parse(renderTemplate(template, TEMPLATE_PROBE));
  } catch {
    return "body-template-invalid";
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return "body-template-invalid";
  return null;
}

/**
 * Build the JSON body a delivery carries.
 * @param {object} note - `{ title, body, text, event, sessionId, time, source, version }`.
 * @param {object} relay - normalized relay config.
 * @returns `{ ok: true, body }` or `{ ok: false, reason }`.
 */
export function relayBody(note, relay) {
  const template = typeof relay?.bodyTemplate === "string" ? relay.bodyTemplate.trim() : "";
  if (template.length === 0) {
    const title = typeof note?.title === "string" && note.title.length > 0 ? note.title : "AGH";
    const body =
      typeof note?.body === "string" && note.body.length > 0
        ? note.body
        : typeof note?.text === "string"
          ? note.text
          : "";
    return { ok: true, body: { title, body, type: typeof relay?.type === "string" ? relay.type : "info" } };
  }
  if (Buffer.byteLength(template, "utf8") > MAX_TEMPLATE_BYTES) return { ok: false, reason: "body-template-too-large" };
  const rendered = renderTemplate(template, note);
  if (Buffer.byteLength(rendered, "utf8") > MAX_RENDERED_BYTES) return { ok: false, reason: "rendered-body-too-large" };
  try {
    const parsed = JSON.parse(rendered);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, reason: "body-template-invalid" };
    return { ok: true, body: parsed };
  } catch {
    return { ok: false, reason: "body-template-invalid" };
  }
}

/**
 * Read the gateway credential file.
 *
 * Accepted documents: `{ "user": "...", "password": "..." }`,
 * `{ "username": "...", "password": "..." }` (Basic auth) or
 * `{ "authorization": "Bearer ..." }` (verbatim header value).
 * @param {string} file - credential file path.
 * @returns {Promise<{ ok: true, authorization: string }|{ ok: false, reason: string }>}
 */
export async function readCredential(file) {
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    return { ok: false, reason: `credentials-unreadable: ${error?.code ?? error?.message ?? String(error)}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "credentials-invalid-json" };
  }
  const data = parsed !== null && typeof parsed === "object" ? parsed : {};
  if (typeof data.authorization === "string" && data.authorization.trim().length > 0) {
    return { ok: true, authorization: data.authorization.trim() };
  }
  const user = typeof data.user === "string" ? data.user : typeof data.username === "string" ? data.username : "";
  const password = typeof data.password === "string" ? data.password : "";
  if (user.length === 0 && password.length === 0) return { ok: false, reason: "credentials-missing-fields" };
  return { ok: true, authorization: `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}` };
}

/**
 * POST one body to the gateway.
 * @param {URL} url - gateway target.
 * @param {object} body - JSON body.
 * @param {object} options - `{ headers, authorization, timeoutMs }`.
 * @returns {Promise<{ ok: boolean, status: number, detail: string, text: string }>}
 */
async function post(url, body, { headers = {}, authorization = null, timeoutMs = 10000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const requestHeaders = {
      "content-type": "application/json",
      accept: "application/json, text/plain;q=0.9, */*;q=0.5",
      ...headers,
    };
    if (authorization !== null) requestHeaders.authorization = authorization;
    const response = await fetch(url, {
      method: "POST",
      headers: requestHeaders,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const raw = await response.text().catch(() => "");
    const text = String(raw ?? "").slice(0, UPSTREAM_BODY_LIMIT);
    return {
      ok: response.ok,
      status: response.status,
      text,
      detail: response.ok ? `gateway-${response.status}` : `gateway-${response.status}${text.length > 0 ? `: ${text}` : ""}`,
    };
  } catch (error) {
    const aborted = error?.name === "AbortError";
    return {
      ok: false,
      status: 0,
      text: String(error?.message ?? error),
      detail: aborted ? `gateway-timeout-${timeoutMs}ms` : `gateway-unreachable: ${error?.message ?? String(error)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Deliver one note through the relay.
 *
 * A 401/403 re-reads the credential file once and retries: a rotated password is
 * the usual cause, and the file is the only place the new one can come from.
 * @param {object} note - the note to forward.
 * @param {object} relay - normalized relay config.
 * @returns {Promise<{ ok: boolean, channel: string, detail: string, status: number }>}
 */
export async function relayNote(note, relay) {
  const target = parseTarget(relay?.target);
  if (!target.ok) return { ok: false, channel: "relay", detail: target.reason, status: 0 };
  const bodyResult = relayBody(note, relay);
  if (!bodyResult.ok) return { ok: false, channel: "relay", detail: bodyResult.reason, status: 0 };

  const credentialsFile = typeof relay?.credentialsFile === "string" ? relay.credentialsFile.trim() : "";
  let authorization = null;
  if (credentialsFile.length > 0) {
    const credential = await readCredential(credentialsFile);
    if (!credential.ok) return { ok: false, channel: "relay", detail: credential.reason, status: 0 };
    authorization = credential.authorization;
  }

  const options = { headers: relay?.headers ?? {}, authorization, timeoutMs: relay?.timeoutMs ?? 10000 };
  let result = await post(target.url, bodyResult.body, options);
  if (credentialsFile.length > 0 && (result.status === 401 || result.status === 403)) {
    const retryCredential = await readCredential(credentialsFile);
    if (retryCredential.ok) result = await post(target.url, bodyResult.body, { ...options, authorization: retryCredential.authorization });
  }
  return { ok: result.ok, channel: "relay", detail: result.detail, status: result.status };
}
