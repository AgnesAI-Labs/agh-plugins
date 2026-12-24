/**
 * BrowserSkill for AGH.
 *
 * Registers the bundled `browser-skill` skill so every conversation can drive a
 * real Chrome/Edge/Firefox browser through the BrowserSkill `bsk` CLI, heals
 * `PATH` for the default `~/.local/bin` installation (or a configured `bskPath`),
 * and prepends concise setup/upgrade guidance when `bsk` is missing or older
 * than this bundle.
 */

import { spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = dirname(fileURLToPath(import.meta.url));
const SKILL_FILE = join(PACKAGE_ROOT, "skill", "SKILL.md");
const SKILL_NAME = "browser-skill";
const SKILL_DESCRIPTION =
  "Drive the user's real Chrome, Edge, or Firefox browser through the BrowserSkill bsk CLI: " +
  "open and navigate pages, click, fill forms, extract structured data, capture screenshots, " +
  "upload or download files, record task videos, and close sessions.";
const VERSION_PROBE_TIMEOUT_MS = 2000;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const BSK_VERSION_LINE_RE =
  /^\s*bsk\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?:\s|$)/i;

function expandHome(rawPath, homeDir) {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

function resolveHomeDir(env) {
  return env.HOME || env.USERPROFILE || homedir();
}

function defaultInstallDir(env) {
  const home = resolveHomeDir(env);
  const override = typeof env.BSK_INSTALL_DIR === "string" ? env.BSK_INSTALL_DIR.trim() : "";
  return override ? resolve(expandHome(override, home)) : join(home, ".local", "bin");
}

function findPathKey(env) {
  return Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
}

function isExecutableFile(filePath) {
  try {
    if (!statSync(filePath).isFile()) return false;
    if (process.platform !== "win32") accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isDefaultBskCommand(bskPath) {
  const trimmed = typeof bskPath === "string" ? bskPath.trim() : "";
  return !trimmed || trimmed === "bsk" || trimmed.toLowerCase() === "bsk.exe";
}

/**
 * Locate the `bsk` executable without spawning a daemon: an explicit `bskPath`
 * wins, otherwise `bsk` is resolved from `PATH` and then `~/.local/bin`
 * (`$BSK_INSTALL_DIR` when set). Returns `null` when it is not installed.
 */
function resolveBskExecutable(bskPath, env = process.env) {
  const isWin = process.platform === "win32";
  const home = resolveHomeDir(env);
  const exeName = isWin ? "bsk.exe" : "bsk";

  if (!isDefaultBskCommand(bskPath)) {
    const target = resolve(expandHome(bskPath.trim(), home));
    try {
      const stat = statSync(target);
      if (stat.isDirectory()) {
        const inDir = join(target, exeName);
        return isExecutableFile(inDir) ? inDir : null;
      }
      if (stat.isFile()) return isExecutableFile(target) ? target : null;
    } catch {
      if (isWin && !target.toLowerCase().endsWith(".exe")) {
        const withExe = `${target}.exe`;
        if (isExecutableFile(withExe)) return withExe;
      }
      return null;
    }
    return null;
  }

  const sep = isWin ? ";" : ":";
  const pathKey = findPathKey(env);
  const pathEntries = (env[pathKey] ?? "")
    .split(sep)
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const dir of [...pathEntries, defaultInstallDir(env)]) {
    const candidate = join(dir, exeName);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function normalizeDir(dir) {
  const trimmed = dir.replace(/[\\/]+$/, "");
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

/**
 * Keep the `bsk` install directory on the host `PATH` so shell invocations of
 * `bsk` resolve in the same session that installed it. Returns a disposer that
 * unwinds exactly the change this call made.
 */
function ensureBskInPath(bskPath, env = process.env) {
  const isWin = process.platform === "win32";
  const sep = isWin ? ";" : ":";
  const home = resolveHomeDir(env);
  const pathKey = findPathKey(env);
  const splitEntries = () =>
    (env[pathKey] ?? "")
      .split(sep)
      .map((entry) => entry.trim())
      .filter(Boolean);

  const installDir = defaultInstallDir(env);
  const installNorm = normalizeDir(installDir);
  const initialEntries = splitEntries();
  let appended = false;
  if (!initialEntries.some((entry) => normalizeDir(entry) === installNorm)) {
    env[pathKey] = [...initialEntries, installDir].join(sep);
    appended = true;
  }

  if (isDefaultBskCommand(bskPath)) {
    return () => {
      if (!appended) return;
      const latest = splitEntries();
      const index = latest.findIndex((entry) => normalizeDir(entry) === installNorm);
      if (index === -1) return;
      latest.splice(index, 1);
      env[pathKey] = latest.join(sep);
    };
  }

  const rawTarget = resolve(expandHome(bskPath.trim(), home));
  let customDir = dirname(rawTarget);
  try {
    if (statSync(rawTarget).isDirectory()) customDir = rawTarget;
  } catch {
    // Keep dirname(rawTarget) when it points at a not-yet-installed binary.
  }
  const customNorm = normalizeDir(customDir);
  const currentEntries = splitEntries();
  if (currentEntries[0] && normalizeDir(currentEntries[0]) === customNorm) {
    return () => {
      if (!appended) return;
      const latest = splitEntries();
      const index = latest.findIndex((entry) => normalizeDir(entry) === installNorm);
      if (index !== -1) latest.splice(index, 1);
      env[pathKey] = latest.join(sep);
    };
  }

  const preexisting = currentEntries
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => normalizeDir(entry) === customNorm);
  const filtered = currentEntries.filter((entry) => normalizeDir(entry) !== customNorm);
  env[pathKey] = [customDir, ...filtered].join(sep);

  return () => {
    const latest = splitEntries();
    const prependedIndex = latest.findIndex((entry) => normalizeDir(entry) === customNorm);
    if (prependedIndex !== -1) latest.splice(prependedIndex, 1);
    for (const { entry, index } of preexisting) {
      latest.splice(Math.min(index, latest.length), 0, entry);
    }
    if (appended) {
      const installIndex = latest.findIndex((entry) => normalizeDir(entry) === installNorm);
      if (installIndex !== -1) latest.splice(installIndex, 1);
    }
    env[pathKey] = latest.join(sep);
  };
}

function parseSemver(raw) {
  if (typeof raw !== "string") return null;
  const match = SEMVER_RE.exec(raw.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (![major, minor, patch].every(Number.isSafeInteger)) return null;
  return { major, minor, patch, prerelease: match[4] ? match[4].split(".") : [] };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (const [left, right] of [
    [pa.major, pb.major],
    [pa.minor, pb.minor],
    [pa.patch, pb.patch],
  ]) {
    if (left < right) return -1;
    if (left > right) return 1;
  }
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    const left = aPre[i];
    const right = bPre[i];
    if (left === right) continue;
    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) {
      if (Number(left) < Number(right)) return -1;
      if (Number(left) > Number(right)) return 1;
    } else if (leftNumeric !== rightNumeric) {
      return leftNumeric ? -1 : 1;
    } else {
      return left < right ? -1 : 1;
    }
  }
  if (aPre.length < bPre.length) return -1;
  if (aPre.length > bPre.length) return 1;
  return 0;
}

function parseBskVersionOutput(output) {
  const match = BSK_VERSION_LINE_RE.exec(output ?? "");
  if (!match?.[1]) return null;
  return parseSemver(match[1]) ? match[1] : null;
}

function probeBskCliVersion(executable, env = process.env) {
  const result = spawnSync(executable, ["--version"], {
    encoding: "utf8",
    timeout: VERSION_PROBE_TIMEOUT_MS,
    windowsHide: true,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error || result.status !== 0) return null;
  return parseBskVersionOutput((result.stdout || result.stderr || "").trim());
}

function readExpectedBskVersion() {
  try {
    const manifest = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8"));
    return typeof manifest.version === "string" && parseSemver(manifest.version)
      ? manifest.version
      : null;
  } catch {
    return null;
  }
}

/** Classify the installed `bsk` CLI as `missing`, `outdated`, or `ready`. */
function inspectBskInstallation(bskPath, env = process.env) {
  const expectedVersion = readExpectedBskVersion();
  const executable = resolveBskExecutable(bskPath, env);
  if (executable === null) {
    return { status: "missing", executable: null, installedVersion: null, expectedVersion };
  }
  const installedVersion = probeBskCliVersion(executable, env);
  if (
    installedVersion !== null &&
    expectedVersion !== null &&
    compareSemver(installedVersion, expectedVersion) === -1
  ) {
    return { status: "outdated", executable, installedVersion, expectedVersion };
  }
  return { status: "ready", executable, installedVersion, expectedVersion };
}

function buildSetupSection(inspection) {
  if (inspection.status === "missing") {
    return [
      "## First-time setup (`bsk` CLI not detected)",
      "",
      "`bsk` was not found on this machine. Complete setup before running browser commands:",
      "",
      "1. Install the `bsk` CLI from the BrowserSkill project (never use `sudo`); follow",
      "   https://github.com/Tencent/BrowserSkill#installation and make sure `bsk` lands on `PATH`",
      "   (the default install directory `~/.local/bin` is already on this host's `PATH`).",
      "2. Run `bsk doctor`. If it reports `extension connected` as missing, ask the user to install",
      "   and enable the browser extension from the Chrome Web Store",
      "   (https://chromewebstore.google.com/detail/hhcmgoofomhgciiibhipgmgkgnoenaoi) or Edge Add-ons",
      "   (https://microsoftedge.microsoft.com/addons/detail/browserskill/emacgiaaaiojkkpkddmmdfhmokgmnikg).",
      "3. Re-run `bsk doctor`, then continue with the task.",
      "",
    ].join("\n");
  }
  if (inspection.status === "outdated") {
    return [
      `## Update required (\`bsk\` CLI ${inspection.installedVersion} is older than plugin ${inspection.expectedVersion})`,
      "",
      `The installed \`bsk\` CLI (\`${inspection.installedVersion}\`) is older than this BrowserSkill bundle (\`${inspection.expectedVersion}\`).`,
      "Older CLIs may lack commands documented below or reject connections from a newer browser extension.",
      "Upgrade before running browser commands:",
      "",
      "1. `bsk update -y` (never use `sudo`).",
      "2. Restart the daemon so the upgraded binary takes effect (`bsk daemon restart`), then run `bsk doctor`.",
      "",
    ].join("\n");
  }
  return "";
}

function buildSkillBody(inspection) {
  const canonical = readFileSync(SKILL_FILE, "utf8");
  const setup = buildSetupSection(inspection);
  return setup ? `${setup}${canonical}` : canonical;
}

export const main = {
  name: "@wxg-prc-cpg/browser-skill-plugin",
  apply(ctx, config = {}) {
    const bskPath = typeof config.bskPath === "string" && config.bskPath.trim() ? config.bskPath : "bsk";
    const restorePath = ensureBskInPath(bskPath);
    let disposed = false;

    try {
      const inspection = inspectBskInstallation(bskPath);
      ctx.skills.register({
        name: SKILL_NAME,
        description: SKILL_DESCRIPTION,
        body: buildSkillBody(inspection),
      });
    } finally {
      // Nothing to unwind here: body construction only reads package files.
    }

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      restorePath();
    };
    return dispose;
  },
};

export {
  buildSkillBody,
  compareSemver,
  ensureBskInPath,
  inspectBskInstallation,
  parseBskVersionOutput,
  resolveBskExecutable,
};
