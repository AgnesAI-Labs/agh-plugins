// OpenPets IPC 传输层（对应上游 src/index.ts 的 sendRequest 与 sendRemoteRequest）。
//
// 单行 JSON + "\n" 分隔；连接与响应各自计时；响应缓冲超过上限即中止。

import net from 'node:net';
import { randomUUID } from 'node:crypto';

import { parseIpcEndpoint } from './discovery.mjs';
import {
  connectTimeoutMs,
  maxRemoteMessageBytes,
  openPetsIpcVersion,
  openPetsRemoteProtocol,
  openPetsRemoteVersion,
  parseIpcResponse,
  parseRemoteResponse,
  remoteConnectTimeoutMs,
  remoteResponseTimeoutMs,
  OpenPetsClientError,
} from './protocol.mjs';

const MAX_MESSAGE_BYTES = 16 * 1024;

export function sendRequest(discovery, method, params, options = {}) {
  const request = {
    id: randomUUID(),
    version: openPetsIpcVersion,
    token: discovery.token,
    method,
    params,
  };

  const requestLine = `${JSON.stringify(request)}\n`;
  if (Buffer.byteLength(requestLine, 'utf8') > MAX_MESSAGE_BYTES) {
    return Promise.reject(new OpenPetsClientError('request_too_large', 'OpenPets IPC request is too large.'));
  }

  return new Promise((resolve, reject) => {
    let endpoint;
    try {
      endpoint = parseIpcEndpoint(discovery.endpoint);
    } catch (error) {
      reject(error);
      return;
    }

    const socket = endpoint.kind === 'tcp'
      ? net.createConnection({ host: endpoint.host, port: endpoint.port })
      : net.createConnection(endpoint.path);

    let buffer = '';
    let settled = false;

    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(responseTimer);
      socket.destroy();
      if (error) reject(error);
      else resolve(result);
    };

    const connectTimer = setTimeout(
      () => finish(new OpenPetsClientError('connect_timeout', 'Timed out connecting to OpenPets.')),
      options.connectTimeoutMs ?? connectTimeoutMs,
    );
    const responseTimer = setTimeout(
      () => finish(new OpenPetsClientError('response_timeout', 'Timed out waiting for OpenPets response.')),
      options.responseTimeoutMs ?? responseTimeoutMs,
    );

    socket.setEncoding('utf8');
    socket.once('connect', () => {
      clearTimeout(connectTimer);
      socket.write(requestLine);
    });
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, 'utf8') > MAX_MESSAGE_BYTES) {
        finish(new OpenPetsClientError('response_too_large', 'OpenPets IPC response is too large.'));
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      try {
        const parsed = parseIpcResponse(JSON.parse(buffer.slice(0, newline)));
        if (parsed.ok) finish(undefined, parsed.result);
        else finish(new OpenPetsClientError(parsed.error.code, parsed.error.message));
      } catch (error) {
        finish(error);
      }
    });
    socket.once('error', (error) => {
      finish(new OpenPetsClientError('unavailable', error.message));
    });
    socket.once('end', () => {
      if (!settled) finish(new OpenPetsClientError('connection_closed', 'OpenPets closed the IPC connection before responding.'));
    });
  });
}

export function sendRemoteRequest({ endpoint, token, clientId }, method, params, options = {}) {
  const request = {
    id: randomUUID(),
    protocol: openPetsRemoteProtocol,
    version: openPetsRemoteVersion,
    ...(clientId === undefined ? {} : { clientId }),
    token,
    method,
    params,
  };

  const requestLine = `${JSON.stringify(request)}\n`;
  if (Buffer.byteLength(requestLine, 'utf8') > maxRemoteMessageBytes) {
    return Promise.reject(new OpenPetsClientError('request_too_large', 'Remote request is too large.'));
  }

  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: endpoint.host, port: endpoint.port });
    let buffer = '';
    let settled = false;

    let responseTimer = null;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      if (responseTimer) clearTimeout(responseTimer);
      socket.destroy();
      if (error) reject(error);
      else resolve(result);
    };

    const connectTimer = setTimeout(
      () => finish(new OpenPetsClientError('connect_timeout', 'Timed out connecting to remote OpenPets.')),
      options.connectTimeoutMs ?? remoteConnectTimeoutMs,
    );

    socket.setEncoding('utf8');
    socket.once('connect', () => {
      clearTimeout(connectTimer);
      responseTimer = setTimeout(
        () => finish(new OpenPetsClientError('response_timeout', 'Timed out waiting for remote OpenPets response.')),
        options.responseTimeoutMs ?? remoteResponseTimeoutMs,
      );
      socket.write(requestLine);
    });
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, 'utf8') > maxRemoteMessageBytes) {
        finish(new OpenPetsClientError('response_too_large', 'Remote response is too large.'));
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      try {
        const parsed = parseRemoteResponse(JSON.parse(buffer.slice(0, newline)));
        if (parsed.id !== request.id) {
          throw new OpenPetsClientError('invalid_remote_response', 'Remote response id does not match the request.');
        }
        if (parsed.ok) finish(undefined, parsed.result);
        else finish(new OpenPetsClientError(parsed.error.code ?? 'remote_request_failed', 'Remote request failed.'));
      } catch (error) {
        finish(error);
      }
    });
    socket.once('error', () => finish(new OpenPetsClientError('unavailable', 'Remote OpenPets is unavailable.')));
    socket.once('end', () => {
      if (!settled) finish(new OpenPetsClientError('connection_closed', 'Remote OpenPets closed the connection.'));
    });
  });
}
