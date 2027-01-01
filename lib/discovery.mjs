// OpenPets discovery 文件与端点校验（对应上游 src/discovery.ts）。
//
// 平台路径、端点白名单与安全检查与桌面端保持一致：
// - macOS: ~/Library/Application Support/OpenPets/runtime/ipc.json
// - Windows: %APPDATA%/OpenPets/runtime/ipc.json
// - Linux: $XDG_RUNTIME_DIR/openpets/ipc.json（仅当目录为 0700 且属主为本用户）
//          否则 ~/.config/OpenPets/runtime/ipc.json
// 端点只接受 OpenPets 的 Unix socket、Windows 命名管道，或私有/本地地址的 TCP。

import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { isIPv4, isIPv6 } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { isRecord, openPetsIpcProtocol, openPetsIpcVersion, OpenPetsClientError } from './protocol.mjs';

export function getDiscoveryFilePath() {
  if (process.env.OPENPETS_DISCOVERY_FILE) return process.env.OPENPETS_DISCOVERY_FILE;

  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'OpenPets', 'runtime', 'ipc.json');
  }

  if (process.platform === 'win32') {
    return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'OpenPets', 'runtime', 'ipc.json');
  }

  const xdg = getSecureXdgRuntimeDir();
  if (xdg) return join(xdg, 'openpets', 'ipc.json');

  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'OpenPets', 'runtime', 'ipc.json');
}

export function readDiscoveryFile(path = getDiscoveryFilePath()) {
  let raw;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) throw new OpenPetsClientError('invalid_discovery', 'OpenPets discovery path is not a file.');
    if (stat.size > 16 * 1024) throw new OpenPetsClientError('invalid_discovery', 'OpenPets discovery file is too large.');
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if (error instanceof OpenPetsClientError) throw error;
    throw new OpenPetsClientError(
      'unavailable',
      `OpenPets discovery file is unavailable: ${error instanceof Error ? error.message : 'unknown error'}`,
    );
  }

  try {
    return validateDiscovery(JSON.parse(raw));
  } catch (error) {
    if (error instanceof OpenPetsClientError) throw error;
    throw new OpenPetsClientError('invalid_discovery', 'OpenPets discovery file is malformed JSON.');
  }
}

export function validateDiscovery(value) {
  if (!isRecord(value)) throw new OpenPetsClientError('invalid_discovery', 'Discovery must be an object.');
  if (value.protocol !== openPetsIpcProtocol) throw new OpenPetsClientError('invalid_discovery', 'Discovery protocol is invalid.');
  if (value.protocolVersion !== openPetsIpcVersion) {
    throw new OpenPetsClientError('invalid_discovery', 'Discovery protocol version is invalid.');
  }
  if (typeof value.endpoint !== 'string') throw new OpenPetsClientError('invalid_discovery', 'Discovery endpoint is invalid.');
  if (typeof value.token !== 'string' || value.token.length < 16 || value.token.length > 256) {
    throw new OpenPetsClientError('invalid_discovery', 'Discovery token is invalid.');
  }
  if (typeof value.appVersion !== 'string') throw new OpenPetsClientError('invalid_discovery', 'Discovery app version is invalid.');
  if (typeof value.pid !== 'number' || !Number.isInteger(value.pid) || value.pid <= 0) {
    throw new OpenPetsClientError('invalid_discovery', 'Discovery pid is invalid.');
  }
  if (value.platform !== 'darwin' && value.platform !== 'linux' && value.platform !== 'win32') {
    throw new OpenPetsClientError('invalid_discovery', 'Discovery platform is invalid.');
  }

  const endpoint = parseIpcEndpoint(value.endpoint);
  if (value.platform !== process.platform && !allowsCrossPlatformDiscovery(endpoint)) {
    throw new OpenPetsClientError('invalid_discovery', 'Discovery platform does not match this client.');
  }

  return {
    protocolVersion: openPetsIpcVersion,
    protocol: openPetsIpcProtocol,
    endpoint: value.endpoint,
    token: value.token,
    appVersion: value.appVersion,
    pid: value.pid,
    platform: value.platform,
  };
}

export function validateEndpoint(endpoint) {
  parseIpcEndpoint(endpoint);
}

export function parseIpcEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length < 1 || endpoint.length > 240) {
    throw new OpenPetsClientError('invalid_discovery', 'Discovery endpoint length is invalid.');
  }
  if (endpoint.includes('\0')) throw new OpenPetsClientError('invalid_discovery', 'Discovery endpoint contains NUL.');
  if (endpoint.startsWith('tcp://')) return parseTcpEndpoint(endpoint);

  if (process.platform === 'win32') {
    if (!endpoint.startsWith('\\\\.\\pipe\\openpets-') || endpoint.includes('/')) {
      throw new OpenPetsClientError('invalid_discovery', 'Discovery endpoint is not an OpenPets named pipe.');
    }
    return { kind: 'path', path: endpoint };
  }

  if (!endpoint.startsWith('/') || endpoint.includes('://') || endpoint.includes('..')) {
    throw new OpenPetsClientError('invalid_discovery', 'Discovery endpoint is not an absolute Unix socket path.');
  }
  if (!basename(endpoint).startsWith('openpets-') || !basename(endpoint).endsWith('.sock')) {
    throw new OpenPetsClientError('invalid_discovery', 'Discovery endpoint filename is not an OpenPets socket.');
  }

  const parent = dirname(endpoint);
  const parentName = basename(parent);
  const isTmpRuntime = parent.startsWith('/tmp/') && parentName.startsWith('openpets-');
  const isXdgRuntime = parentName === 'openpets';
  if (!isTmpRuntime && !isXdgRuntime) {
    throw new OpenPetsClientError('invalid_discovery', 'Discovery endpoint is outside an expected OpenPets runtime directory.');
  }

  return { kind: 'path', path: endpoint };
}

function parseTcpEndpoint(endpoint) {
  const authorityMatch = /^tcp:\/\/(\[[0-9A-Fa-f:]+\]|[^:/?#]+):(\d+)\/?$/.exec(endpoint);
  if (!authorityMatch) {
    throw new OpenPetsClientError(
      'invalid_discovery',
      'Discovery TCP endpoint must be tcp://<host>:<port> with no credentials, path, query, or fragment.',
    );
  }

  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw new OpenPetsClientError('invalid_discovery', 'Discovery TCP endpoint is invalid.');
  }
  if (url.protocol !== 'tcp:' || url.username || url.password || (url.pathname !== '' && url.pathname !== '/') || url.search || url.hash) {
    throw new OpenPetsClientError(
      'invalid_discovery',
      'Discovery TCP endpoint must be tcp://<host>:<port> with no credentials, path, query, or fragment.',
    );
  }

  const rawHost = authorityMatch[1];
  const rawPort = authorityMatch[2];

  // 用 http:（WHATWG 特殊 scheme）规范化八进制/十六进制/整数形式的 IPv4 与 IPv6，
  // 避免非常规写法绕过私有地址边界。
  let normalizedUrl;
  try {
    normalizedUrl = new URL(`http://${rawHost}:${rawPort}`);
  } catch {
    throw new OpenPetsClientError('invalid_discovery', 'Discovery TCP endpoint is invalid.');
  }

  let host;
  if (rawHost.startsWith('[') && rawHost.endsWith(']')) {
    const normalizedIpv6 = normalizedUrl.hostname.startsWith('[') && normalizedUrl.hostname.endsWith(']')
      ? normalizedUrl.hostname.slice(1, -1).toLowerCase()
      : rawHost.slice(1, -1).toLowerCase();
    if (!isIPv6(normalizedIpv6) || normalizedIpv6.includes('.')) {
      throw new OpenPetsClientError('invalid_discovery', 'Discovery TCP endpoint IPv6 host is invalid.');
    }
    if (!isIpv6Loopback(normalizedIpv6) && !isIpv6Ula(normalizedIpv6)) {
      throw new OpenPetsClientError(
        'invalid_discovery',
        `Discovery TCP endpoint IPv6 host ${normalizedIpv6} is not loopback (::1) or ULA (fc00::/7).`,
      );
    }
    host = normalizedIpv6;
  } else {
    if (normalizedUrl.hostname !== rawHost.toLowerCase()) {
      throw new OpenPetsClientError('invalid_discovery', 'Discovery TCP endpoint host is invalid.');
    }
    if (rawHost === '0.0.0.0' || rawHost === '::') {
      throw new OpenPetsClientError('invalid_discovery', 'Discovery TCP endpoint cannot use a wildcard address.');
    }
    if (isCanonicalIpv4(rawHost)) {
      if (!isPrivateOrLocalIpv4(rawHost)) {
        throw new OpenPetsClientError(
          'invalid_discovery',
          `Discovery TCP endpoint host ${rawHost} is not a private/local IPv4 address. Only loopback (127.0.0.1), private (10.x.x.x, 172.16-31.x.x, 192.168.x.x), link-local (169.254.x.x), or Tailscale/CGNAT (100.64-127.x.x) addresses are allowed.`,
        );
      }
      host = rawHost;
    } else if (isValidHostname(rawHost)) {
      host = rawHost.toLowerCase();
    } else {
      throw new OpenPetsClientError(
        'invalid_discovery',
        'Discovery TCP endpoint host must be a valid private IPv4/IPv6 address or hostname.',
      );
    }
  }

  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65_535 || String(port) !== rawPort) {
    throw new OpenPetsClientError('invalid_discovery', 'Discovery TCP endpoint port is invalid.');
  }

  return { kind: 'tcp', host, port };
}

function isValidHostname(host) {
  if (host.length < 1 || host.length > 253) return false;
  const labels = host.split('.');
  if (labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return false;
  return /[a-z]/i.test(labels[labels.length - 1]);
}

function parseIpv6Groups(address) {
  if (!isIPv6(address)) return null;
  const lower = address.toLowerCase();
  if (lower.includes('.')) return null;
  const halves = lower.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 ? left.length !== 8 : missing < 1) return null;
  const parts = halves.length === 1 ? left : [...left, ...Array.from({ length: missing }, () => '0'), ...right];
  const groups = parts.map((part) => Number.parseInt(part, 16));
  if (groups.some((group) => !Number.isInteger(group) || group < 0 || group > 0xffff)) return null;
  return groups;
}

function isIpv6Loopback(address) {
  const groups = parseIpv6Groups(address);
  if (!groups) return false;
  return groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1;
}

function isIpv6Ula(address) {
  const groups = parseIpv6Groups(address);
  if (!groups) return false;
  return (groups[0] & 0xfe00) === 0xfc00;
}

function isCanonicalIpv4(host) {
  if (!isIPv4(host)) return false;
  return host.split('.').every((part) => String(Number(part)) === part);
}

function isPrivateOrLocalIpv4(host) {
  if (!isCanonicalIpv4(host)) return false;
  const parts = host.split('.').map(Number);
  if (parts[0] === 127) return true;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 169 && parts[1] === 254) return true;
  if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
  return false;
}

function allowsCrossPlatformDiscovery(endpoint) {
  // 校验通过的 TCP 端点支持跨平台客户端（WSL、Docker、Tailscale）。
  return endpoint.kind === 'tcp';
}

function getSecureXdgRuntimeDir() {
  const dir = process.env.XDG_RUNTIME_DIR;
  if (!dir || !existsSync(dir)) return null;
  try {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return null;
    if ((stat.mode & 0o777) !== 0o700) return null;
    return dir;
  } catch {
    return null;
  }
}
