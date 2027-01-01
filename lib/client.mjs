// OpenPets 客户端（对应上游 src/index.ts 的 createOpenPetsClient）。
//
// 本地模式读取桌面端写出的 discovery 文件；远端模式（显式端点/令牌或
// OPENPETS_REMOTE_* 环境变量）支持 status、pet.react、pet.say 三个方法。

import { randomUUID } from 'node:crypto';
import { posix, win32 } from 'node:path';

import { getDiscoveryFilePath, parseIpcEndpoint, readDiscoveryFile } from './discovery.mjs';
import {
  allowedReactions,
  isRecord,
  OpenPetsClientError,
  parseRemoteEndpoint,
  validateReaction,
  validateRemoteClientId,
  validateRemoteMessage,
  validateRemoteToken,
} from './protocol.mjs';
import { sendRemoteRequest, sendRequest } from './transport.mjs';

const SESSION_NONCE = randomUUID();

const REMOTE_METHODS = new Set(['status', 'pet.react', 'pet.say']);

export const defaultTimeouts = {
  hello: 3_000,
  status: 3_000,
  listPets: 6_000,
  catalog: 60_000,
  companions: 15_000,
  guide: 15_000,
  context: 30_000,
  diagnostics: 30_000,
  plugins: 20_000,
  install: 120_000,
  remove: 30_000,
  lease: 6_000,
  react: 3_000,
  say: 3_000,
  media: 6_000,
};

export function resolveRemoteConfig(env = process.env) {
  const endpoint = env.OPENPETS_REMOTE_ENDPOINT;
  const token = env.OPENPETS_REMOTE_TOKEN;
  if (endpoint === undefined && token === undefined) return null;
  if (!endpoint || !token) {
    throw new OpenPetsClientError(
      'invalid_remote_configuration',
      'Remote configuration is incomplete: OPENPETS_REMOTE_ENDPOINT and OPENPETS_REMOTE_TOKEN must both be set.',
    );
  }
  return {
    endpoint: parseRemoteEndpoint(endpoint),
    token: validateRemoteToken(token),
    clientId: validateRemoteClientId(env.OPENPETS_REMOTE_CLIENT_ID),
  };
}

export function createOpenPetsClient(options = {}) {
  const env = options.env ?? process.env;
  const remote = options.remote ?? resolveRemoteConfig(env);
  const discoveryPath = options.discoveryPath ?? undefined;

  const unsupportedRemote = () => Promise.reject(new OpenPetsClientError(
    'remote_method_not_supported',
    'This operation is not available in remote mode; start the OpenPets desktop app on this machine and use local discovery instead.',
  ));

  const discovered = (method, params, timeoutKey) => sendRequest(
    readDiscoveryFile(discoveryPath),
    method,
    params,
    { responseTimeoutMs: defaultTimeouts[timeoutKey] },
  );

  const remoteCall = (method, params) => sendRemoteRequest(remote, method, params);

  return {
    transport: remote ? 'remote' : 'local',
    discoveryPath: remote ? null : (discoveryPath ?? getDiscoveryFilePath()),

    hello: () => (remote ? remoteCall('status', {}) : discovered('hello', {}, 'hello')),

    status: async (statusOptions) => {
      try {
        if (remote) return await remoteCall('status', {});
        return await discovered('status', { leaseId: statusOptions?.leaseId }, 'status');
      } catch (error) {
        return {
          ok: false,
          appRunning: false,
          unavailableReason: remote
            ? 'Remote OpenPets is unavailable.'
            : (error instanceof Error ? error.message : 'OpenPets is unavailable.'),
        };
      }
    },

    listPets: async () => (remote ? unsupportedRemote() : parsePetListResult(await discovered('pets.list', {}, 'listPets'))),

    searchCatalog: (query) => (remote
      ? unsupportedRemote()
      : discovered('pets.catalog', normalizeCatalogQuery(query), 'catalog')),

    listCompanions: () => (remote ? unsupportedRemote() : discovered('companions.list', {}, 'companions')),

    guide: () => (remote ? unsupportedRemote() : discovered('app.guide', {}, 'guide')),

    context: () => (remote ? unsupportedRemote() : discovered('app.context', {}, 'context')),

    diagnostics: () => (remote ? unsupportedRemote() : discovered('app.diagnostics', {}, 'diagnostics')),

    listPlugins: () => (remote ? unsupportedRemote() : discovered('plugins.list', {}, 'plugins')),

    getPluginLogs: (pluginId, logOptions) => (remote
      ? unsupportedRemote()
      : discovered(
        'plugins.logs',
        {
          pluginId: validatePluginId(pluginId),
          ...(logOptions?.sinceSeq === undefined ? {} : { sinceSeq: logOptions.sinceSeq }),
          ...(logOptions?.limit === undefined ? {} : { limit: logOptions.limit }),
        },
        'plugins',
      )),

    installPet: async (petId, installOptions) => (remote
      ? unsupportedRemote()
      : parsePetInstallResult(await discovered(
        'pets.install',
        {
          petId: validatePetId(petId),
          ...(installOptions?.show === undefined ? {} : { show: installOptions.show }),
          ...(installOptions?.primary === undefined ? {} : { primary: installOptions.primary }),
        },
        'install',
      ))),

    removePet: (petId) => (remote
      ? unsupportedRemote()
      : discovered('pets.remove', { petId: validatePetId(petId) }, 'remove')),

    acquireLease: (leaseOptions) => (remote
      ? unsupportedRemote()
      : discovered(
        'lease.acquire',
        {
          ...(leaseOptions?.requestedPetId === undefined ? {} : { requestedPetId: validatePetId(leaseOptions.requestedPetId) }),
          clientPid: process.pid,
          sessionNonce: SESSION_NONCE,
        },
        'lease',
      )),

    heartbeatLease: (leaseId) => (remote
      ? unsupportedRemote()
      : discovered('lease.heartbeat', { leaseId: validateLeaseId(leaseId) }, 'lease')),

    releaseLease: (leaseId) => (remote
      ? unsupportedRemote()
      : discovered('lease.release', { leaseId: validateLeaseId(leaseId) }, 'lease')),

    react: (reaction, reactOptions) => {
      if (remote) return remoteCall('pet.react', { reaction: validateReaction(reaction) });
      return discovered('pet.react', { reaction: validateReaction(reaction), leaseId: reactOptions?.leaseId }, 'react');
    },

    say: (message, sayOptions) => {
      if (remote) {
        return remoteCall('pet.say', {
          message: validateRemoteMessage(message),
          ...(sayOptions?.reaction === undefined ? {} : { reaction: validateReaction(sayOptions.reaction) }),
        });
      }
      if (typeof message !== 'string' || message.trim().length === 0) {
        throw new OpenPetsClientError('invalid_params', 'Message must be a non-empty string.');
      }
      if (message.length > 2000) {
        throw new OpenPetsClientError('invalid_params', 'Message must be at most 2000 characters.');
      }
      return discovered(
        'pet.say',
        {
          message,
          reaction: sayOptions?.reaction === undefined ? undefined : validateReaction(sayOptions.reaction),
          leaseId: sayOptions?.leaseId,
        },
        'say',
      );
    },

    showMedia: (path, mediaOptions) => {
      if (remote) return unsupportedRemote();
      if (typeof path !== 'string' || path.trim().length === 0) {
        throw new OpenPetsClientError('invalid_params', 'Media path must be a non-empty string.');
      }
      const trimmedPath = path.trim();
      if (!isLocalAbsolutePath(trimmedPath)) {
        throw new OpenPetsClientError('invalid_params', 'Media path must be absolute.');
      }
      return discovered(
        'pet.showMedia',
        {
          path: trimmedPath,
          message: mediaOptions?.message,
          reaction: mediaOptions?.reaction === undefined ? undefined : validateReaction(mediaOptions.reaction),
          durationMs: mediaOptions?.durationMs,
          clickUrl: mediaOptions?.clickUrl,
          leaseId: mediaOptions?.leaseId,
        },
        'media',
      );
    },

    validateEndpoint: (endpoint) => parseIpcEndpoint(endpoint),
    reactions: allowedReactions,
  };
}

export function parsePetListResult(value) {
  if (!isRecord(value) || value.ok !== true || !Array.isArray(value.pets) || typeof value.defaultPetId !== 'string') {
    throw new OpenPetsClientError('invalid_response', 'OpenPets pet list response is invalid.');
  }
  return { ok: true, defaultPetId: value.defaultPetId, pets: value.pets.map(parsePetListItem) };
}

function parsePetListItem(value) {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.displayName !== 'string'
    || typeof value.builtIn !== 'boolean' || typeof value.broken !== 'boolean') {
    throw new OpenPetsClientError('invalid_response', 'OpenPets pet list item is invalid.');
  }
  return {
    id: value.id,
    displayName: value.displayName,
    builtIn: value.builtIn,
    broken: value.broken,
    ...(typeof value.companionId === 'string' ? { companionId: value.companionId } : {}),
    ...(typeof value.visible === 'boolean' ? { visible: value.visible } : {}),
    ...(typeof value.roamingEnabled === 'boolean' ? { roamingEnabled: value.roamingEnabled } : {}),
    ...(typeof value.primary === 'boolean' ? { primary: value.primary } : {}),
    ...(value.format === 'classic' || value.format === 'motion' ? { format: value.format } : {}),
  };
}

export function parsePetInstallResult(value) {
  if (!isRecord(value) || value.ok !== true || typeof value.petId !== 'string'
    || typeof value.displayName !== 'string' || value.installed !== true) {
    throw new OpenPetsClientError('invalid_response', 'OpenPets pet install response is invalid.');
  }
  return {
    ok: true,
    petId: value.petId,
    displayName: value.displayName,
    installed: true,
    ...(typeof value.companionId === 'string' ? { companionId: value.companionId } : {}),
    ...(typeof value.visible === 'boolean' ? { visible: value.visible } : {}),
    ...(typeof value.primary === 'boolean' ? { primary: value.primary } : {}),
  };
}

export function validatePetId(value) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value) || value === 'builtin') {
    throw new OpenPetsClientError(
      'invalid_pet_id',
      'Invalid OpenPets pet id: use lowercase letters, digits, "_" or "-", 1-64 characters, and not "builtin".',
    );
  }
  return value;
}

function validatePluginId(value) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9._-]{1,62}[a-z0-9]$/.test(value)) {
    throw new OpenPetsClientError('invalid_plugin_id', 'Invalid OpenPets plugin id.');
  }
  return value;
}

function validateLeaseId(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 120 || /[\0\r\n]/.test(value)) {
    throw new OpenPetsClientError('invalid_params', 'Invalid lease id.');
  }
  return value;
}

function normalizeCatalogQuery(query) {
  const input = isRecord(query) ? query : {};
  const out = {};
  if (typeof input.query === 'string' && input.query.trim()) out.query = input.query.trim().slice(0, 120);
  if (input.format === 'all' || input.format === 'motion' || input.format === 'classic') out.format = input.format;
  if (input.sort === 'recommended' || input.sort === 'downloads' || input.sort === 'hearts' || input.sort === 'newest') {
    out.sort = input.sort;
  }
  if (typeof input.limit === 'number' && Number.isInteger(input.limit) && input.limit >= 1 && input.limit <= 100) {
    out.limit = input.limit;
  }
  return out;
}

function isLocalAbsolutePath(value) {
  return posix.isAbsolute(value) || win32.isAbsolute(value);
}
