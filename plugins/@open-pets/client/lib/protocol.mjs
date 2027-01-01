// OpenPets IPC 协议常量与响应解析（对应上游 src/protocol.ts 与 src/remote-protocol.ts）。
//
// 线上字段名、协议取值、超时与大小限制保持与桌面端一致；社区插件只改写
// 宿主接线方式，不改写协议本身。

export const openPetsIpcProtocol = 'openpets-ipc';
export const openPetsIpcVersion = 1;
export const connectTimeoutMs = 2_000;
export const responseTimeoutMs = 3_000;

export const openPetsRemoteProtocol = 'openpets-remote';
export const openPetsRemoteVersion = 1;
export const maxRemoteMessageBytes = 4 * 1024;
export const remoteConnectTimeoutMs = 2_000;
export const remoteResponseTimeoutMs = 3_000;

export const allowedReactions = [
  'idle',
  'thinking',
  'working',
  'editing',
  'running',
  'testing',
  'waiting',
  'waving',
  'success',
  'error',
  'celebrating',
];

export class OpenPetsClientError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'OpenPetsClientError';
    this.code = code;
  }
}

export function isRecord(value) {
  return typeof value === 'object' && value !== null;
}

export function validateReaction(value) {
  if (typeof value !== 'string' || !allowedReactions.includes(value)) {
    throw new OpenPetsClientError(
      'invalid_reaction',
      `Invalid OpenPets reaction. Allowed reactions: ${allowedReactions.join(', ')}.`,
    );
  }
  return value;
}

export function parseIpcResponse(value) {
  if (!isRecord(value)) throw new OpenPetsClientError('invalid_response', 'IPC response must be an object.');
  if (typeof value.id !== 'string' && value.id !== null) {
    throw new OpenPetsClientError('invalid_response', 'IPC response id is invalid.');
  }
  if (value.ok === true) return { id: value.id, ok: true, result: value.result };
  if (value.ok === false && isRecord(value.error) && typeof value.error.code === 'string' && typeof value.error.message === 'string') {
    return { id: value.id, ok: false, error: { code: value.error.code, message: value.error.message } };
  }
  throw new OpenPetsClientError('invalid_response', 'IPC response shape is invalid.');
}

export function parseRemoteResponse(value) {
  if (!isRecord(value) || (typeof value.id !== 'string' && value.id !== null)) {
    throw new OpenPetsClientError('invalid_remote_response', 'Remote response is invalid.');
  }
  if (value.ok === true) return { id: value.id, ok: true, result: value.result };
  if (value.ok === false && isRecord(value.error) && typeof value.error.code === 'string' && typeof value.error.message === 'string') {
    return { id: value.id, ok: false, error: { code: value.error.code, message: value.error.message } };
  }
  throw new OpenPetsClientError('invalid_remote_response', 'Remote response is invalid.');
}

export function validateRemoteToken(value) {
  if (typeof value !== 'string' || value.length < 43 || value.length > 256 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new OpenPetsClientError('invalid_remote_token', 'Remote token is invalid.');
  }
  return value;
}

export function validateRemoteClientId(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 120 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new OpenPetsClientError('invalid_remote_client', 'Remote client id is invalid.');
  }
  return value;
}

export function validateRemoteMessage(value) {
  if (typeof value !== 'string') throw new OpenPetsClientError('invalid_remote_message', 'Remote message is invalid.');
  const message = value.trim();
  if (message.length < 1 || message.length > 140 || Buffer.byteLength(message, 'utf8') > 560 || /[\0\r\n]/.test(message)) {
    throw new OpenPetsClientError(
      'invalid_remote_message',
      'Remote message must be 1-140 characters on a single line (max 560 UTF-8 bytes).',
    );
  }
  return message;
}

// 远端模式只允许私有/本地 IPv4 直连，禁止凭据、路径、查询与片段。
export function parseRemoteEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length < 1 || endpoint.length > 120 || !endpoint.startsWith('tcp://')) {
    throw new OpenPetsClientError('invalid_remote_endpoint', 'Remote endpoint is invalid.');
  }
  const match = /^tcp:\/\/([^:\/?#]+):(\d+)\/?$/.exec(endpoint);
  if (!match) {
    throw new OpenPetsClientError('invalid_remote_endpoint', 'Remote endpoint must be tcp://<private-ipv4>:<port>.');
  }
  const host = match[1];
  if (!isCanonicalIpv4(host) || !isPrivateIpv4(host)) {
    throw new OpenPetsClientError(
      'invalid_remote_endpoint',
      `Remote endpoint host ${host} is not a private/local IPv4 address.`,
    );
  }
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535 || String(port) !== match[2]) {
    throw new OpenPetsClientError('invalid_remote_endpoint', 'Remote endpoint port is invalid.');
  }
  return { kind: 'tcp', host, port };
}

export function isCanonicalIpv4(host) {
  if (typeof host !== 'string' || !isIPv4Like(host)) return false;
  return host.split('.').every((part) => String(Number(part)) === part);
}

function isIPv4Like(host) {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) && host.split('.').every((part) => Number(part) <= 255);
}

export function isPrivateIpv4(host) {
  if (!isCanonicalIpv4(host)) return false;
  const parts = host.split('.').map(Number);
  if (parts[0] === 127 || parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 169 && parts[1] === 254) return true;
  return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}
