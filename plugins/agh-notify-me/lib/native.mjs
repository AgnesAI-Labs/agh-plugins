/**
 * Local desktop notification channels.
 *
 * The upstream package shipped a macOS helper app and a Windows PowerShell
 * toast. Both boil down to one call each, so the port keeps the same three
 * platform channels without a native bundle:
 *
 *   darwin   `osascript` → Notification Center          ("display notification")
 *   win32    `powershell` → Windows toast (AUMID AGH.NotifyMe)
 *   linux    `notify-send` → the desktop's notification daemon
 *
 * Every channel answers `{ ok, channel, detail }`; a missing helper is reported
 * as text, never thrown, because the caller has other channels (and the relay)
 * to fall back to.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

/** App identity used by the Windows toast and the Linux notification. */
export const APP_ID = "AGH.NotifyMe";

/** App name shown next to a Linux notification. */
export const APP_NAME = "AGH";

/** A notifier that has not answered by then is assumed hung. */
const CHANNEL_TIMEOUT_MS = 8000;

/** Longest helper output quoted back in a result. */
const OUTPUT_LIMIT = 400;

/**
 * @param {string} name - executable name.
 * @returns its absolute path when it is on PATH, else null.
 */
export function whichSync(name) {
  const paths = String(process.env.PATH ?? "").split(delimiter).filter((entry) => entry.length > 0);
  for (const dir of paths) {
    const candidate = join(dir, name);
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      // An unreadable PATH entry is not this plugin's problem; keep looking.
    }
  }
  return null;
}

/**
 * @returns the channel this platform uses, one of darwin / win32 / linux / none.
 */
export function localChannel() {
  if (process.platform === "darwin") return "darwin";
  if (process.platform === "win32") return "win32";
  if (process.platform === "linux") return "linux";
  return "none";
}

/**
 * @param {string} channel - a channel from {@link localChannel}.
 * @returns `{ available, command, reason }` describing whether it can run here.
 */
export function channelAvailability(channel = localChannel()) {
  if (channel === "darwin") {
    const command = existsSync("/usr/bin/osascript") ? "/usr/bin/osascript" : whichSync("osascript");
    return { available: command !== null, command, reason: command === null ? "osascript-not-found" : null };
  }
  if (channel === "win32") {
    const command = whichSync("powershell.exe") ?? whichSync("powershell");
    return { available: true, command, reason: command === null ? "powershell-not-on-path" : null };
  }
  if (channel === "linux") {
    const command = whichSync("notify-send");
    return { available: command !== null, command, reason: command === null ? "notify-send-not-found" : null };
  }
  return { available: false, command: null, reason: `unsupported-platform:${process.platform}` };
}

/**
 * Run a helper and resolve with its outcome instead of rejecting.
 * @param {string} command - executable.
 * @param {string[]} args - arguments.
 * @returns {Promise<{ ok: boolean, code: number|null, stdout: string, stderr: string }>}
 */
function run(command, args) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout: CHANNEL_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({
          ok: error === null,
          code: error === null ? 0 : typeof error.code === "number" ? error.code : null,
          stdout: String(stdout ?? "").slice(0, OUTPUT_LIMIT),
          stderr: String(stderr ?? error?.message ?? "").slice(0, OUTPUT_LIMIT),
        });
      },
    );
  });
}

/**
 * Quote a value for the AppleScript string literal it lands in.
 * @param {string} value - user text.
 * @returns the escaped text, without the surrounding quotes.
 */
function appleScriptString(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ");
}

/**
 * Build the PowerShell toast script.
 *
 * The title and body arrive as script arguments, so neither user text nor a
 * quote inside it is ever parsed as PowerShell source.
 * @returns the script text.
 */
function windowsToastScript() {
  return [
    "$ErrorActionPreference = 'Stop'",
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null",
    "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null",
    "$title = $args[0]",
    "$body = $args[1]",
    "$template = '<toast><visual><binding template=\"ToastGeneric\"><text></text><text></text></binding></visual></toast>'",
    '$xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
    '$xml.LoadXml($template)',
    '$nodes = $xml.GetElementsByTagName("text")',
    '$nodes.Item(0).AppendChild($xml.CreateTextNode($title)) > $null',
    '$nodes.Item(1).AppendChild($xml.CreateTextNode($body)) > $null',
    `$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)`,
    `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${APP_ID}').Show($toast)`,
    "Write-Output 'shown'",
  ].join("\n");
}

/**
 * @param {string} textValue - user text.
 * @param {number} limit - maximum characters.
 * @returns the text with control characters flattened.
 */
export function flatten(textValue, limit = 120) {
  const flat = String(textValue ?? "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > limit ? `${flat.slice(0, Math.max(0, limit - 1))}…` : flat;
}

/**
 * Send one local desktop notification.
 * @param {object} note - `{ title, body, subtitle, sound, urgency }`.
 * @param {string} [channel] - override the platform channel.
 * @returns {Promise<{ ok: boolean, channel: string, detail: string }>}
 */
export async function notifyLocal(note, channel = localChannel()) {
  const title = flatten(note?.title || "AGH", 120);
  const body = flatten(note?.body || "", 400);
  const subtitle = flatten(note?.subtitle || "", 80);
  const availability = channelAvailability(channel);
  const label = channel === "darwin" ? "macos-notification-center" : channel === "win32" ? "windows-toast" : channel;

  if (!availability.available) {
    return { ok: false, channel: label, detail: availability.reason ?? "unavailable" };
  }

  if (channel === "darwin") {
    const command = availability.command ?? "/usr/bin/osascript";
    let script = `display notification "${appleScriptString(body)}" with title "${appleScriptString(title)}"`;
    if (subtitle.length > 0) script += ` subtitle "${appleScriptString(subtitle)}"`;
    if (note?.sound !== false) script += ' sound name "Glass"';
    const result = await run(command, ["-e", script]);
    return { ok: result.ok, channel: label, detail: result.ok ? "sent" : (result.stderr || `osascript-exit-${result.code}`) };
  }

  if (channel === "win32") {
    const command = availability.command ?? "powershell.exe";
    const encoded = Buffer.from(windowsToastScript(), "utf16le").toString("base64");
    const result = await run(command, [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      encoded,
      title,
      body,
    ]);
    return { ok: result.ok, channel: label, detail: result.ok ? "sent" : (result.stderr || `powershell-exit-${result.code}`) };
  }

  if (channel === "linux") {
    const args = [`--app-name=${APP_NAME}`, `--urgency=${["low", "normal", "critical"].includes(note?.urgency) ? note.urgency : "normal"}`];
    if (note?.sound === false) {
      // notify-send has no mute switch; the hint only asks the daemon to stay quiet.
      args.push("--hint=boolean:suppress-sound:true");
    }
    args.push(title, body.length > 0 ? body : title);
    const result = await run(availability.command ?? "notify-send", args);
    return { ok: result.ok, channel: label, detail: result.ok ? "sent" : (result.stderr || `notify-send-exit-${result.code}`) };
  }

  return { ok: false, channel: label, detail: availability.reason ?? "no-local-channel" };
}
