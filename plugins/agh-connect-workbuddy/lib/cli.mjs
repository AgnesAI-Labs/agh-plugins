/**
 * Local CodeBuddy CLI bridge, following `src/cli-bridge/runner.ts`.
 *
 * One turn, one token:
 *   argv   -p --input-format stream-json --output-format stream-json --verbose
 *          --max-turns N --permission-mode <mode> [--model M]
 *   stdin  {"type":"user","message":{"role":"user","content":[{"type":"text","text":…}]}}
 *   env    CODEBUDDY_AUTH_TOKEN, CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS=1
 *   stdout NDJSON frames: `control_request` (answered with a denying
 *          `control_response`), `assistant` (text and tool_use blocks), `result`.
 *
 * The prompt never travels on argv, and stdin stays open: the CLI asks for
 * permissions on the same pipe and `plan` mode hangs if it is already closed.
 */

import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'

const MAX_FRAMES = 4 * 1024 * 1024

/** Mask the auth token and any long opaque value before output leaves the child. */
function redact(text, token) {
  let out = String(text ?? '')
  if (typeof token === 'string' && token.length >= 8) out = out.split(token).join('[redacted]')
  return out.replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[redacted]')
}
const PERMISSION_DENY_REASON = '插件只做只读跟随：本机 CodeBuddy CLI 的写操作与授权请求一律拒绝。'

/** `<binary>` -> the script node should run, or the binary itself. */
export function resolveCliEntry(binary) {
  if (/\.(mjs|cjs|js)$/u.test(binary)) return { ok: true, command: process.execPath, entry: binary }
  if (existsSync(binary) && statSync(binary).isFile()) return { ok: true, command: binary, entry: null }
  const candidates = [join(process.cwd(), 'node_modules', '.bin', binary), `/usr/local/bin/${binary}`, `/opt/homebrew/bin/${binary}`]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return { ok: true, command: candidate, entry: null }
  }
  return { ok: true, command: binary, entry: null }
}

function extractText(frame) {
  const blocks = Array.isArray(frame?.message?.content) ? frame.message.content : Array.isArray(frame?.content) ? frame.content : []
  return blocks
    .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean)
}

export function runCliTurn({ prompt, cwd, token, binary = 'codebuddy', maxTurns = 30, permissionMode = 'default', model = '', effort = '', sessionId = '', timeoutMs = 300_000 }) {
  const resolved = resolveCliEntry(binary)
  const args = []
  if (resolved.entry) args.push(resolved.entry)
  args.push('-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--max-turns', String(maxTurns), '--permission-mode', permissionMode)
  if (model) args.push('--model', model)
  if (effort) args.push('--effort', effort)
  if (sessionId) args.push('--session-id', sessionId)
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(resolved.command, args, {
        cwd: cwd || process.cwd(),
        env: {
          ...process.env,
          ...(token ? { CODEBUDDY_AUTH_TOKEN: token } : {}),
          CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS: '1',
        },
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (cause) {
      resolve({ ok: false, text: `无法启动本机 CodeBuddy CLI（${binary}）：${cause.message}。` })
      return
    }
    const assistant = []
    const toolCalls = new Map()
    const denied = []
    let buffer = ''
    let stderr = ''
    let settled = false
    const done = (payload) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child.kill('SIGKILL')
      } catch {
        // already exited
      }
      resolve(payload)
    }
    const timer = setTimeout(() => {
      done({ ok: false, text: `CodeBuddy CLI 在 ${Math.round(timeoutMs / 1000)} 秒内没有返回 result 帧，已终止。` })
    }, timeoutMs)

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      if (settled) return
      buffer += chunk
      if (buffer.length > MAX_FRAMES) {
        done({ ok: false, text: 'CodeBuddy CLI 输出了超长单行，可能是 CLI 构建异常。' })
        return
      }
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (trimmed === '') continue
        let frame
        try {
          frame = JSON.parse(trimmed)
        } catch {
          continue
        }
        if (frame.type === 'control_request') {
          const requestId = typeof frame.request_id === 'string' ? frame.request_id : ''
          const toolName = typeof frame.request?.tool_name === 'string' ? frame.request.tool_name : ''
          if (toolName) denied.push(toolName)
          if (requestId) {
            try {
              child.stdin.write(
                `${JSON.stringify({
                  type: 'control_response',
                  response: {
                    subtype: 'success',
                    request_id: requestId,
                    response: {
                      allowed: false,
                      reason: PERMISSION_DENY_REASON,
                      ...(toolName === 'ExitPlanMode' ? { interrupt: true } : {}),
                    },
                  },
                })}\n`,
              )
            } catch {
              // the pipe may already be closed
            }
          }
          continue
        }
        if (frame.type === 'assistant') {
          for (const piece of extractText(frame)) assistant.push(piece)
          const blocks = Array.isArray(frame?.message?.content) ? frame.message.content : []
          for (const block of blocks) {
            if (block && block.type === 'tool_use' && typeof block.name === 'string') {
              toolCalls.set(block.name, (toolCalls.get(block.name) ?? 0) + 1)
            }
          }
          continue
        }
        if (frame.type === 'result') {
          const text = assistant.join('\n').trim()
          const summary = [...toolCalls.entries()].map(([name, count]) => `${name}×${count}`).join('，')
          done({
            ok: frame.is_error !== true,
            text: redact(
              (text || (typeof frame.result === 'string' ? frame.result : '') || 'CodeBuddy CLI 返回了 result 帧，但没有助手文本。') +
              (summary ? `\n\n工具调用：${summary}` : '') +
              (denied.length ? `\n\n已拒绝的授权请求：${[...new Set(denied)].join('，')}` : ''), token),
          })
          return
        }
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr += chunk
      if (stderr.length > 40_000) stderr = stderr.slice(-20_000)
    })
    child.on('error', (cause) => {
      done({ ok: false, text: `无法启动本机 CodeBuddy CLI（${binary}）：${cause.message}。请确认已安装并在 PATH 中。` })
    })
    child.on('close', (code) => {
      done({
        ok: false,
        text: redact(`CodeBuddy CLI 退出码 ${code}，没有返回 result 帧。${stderr.trim() ? `\n${stderr.trim().split('\n').slice(-4).join('\n')}` : ''}`, token),
      })
    })
    try {
      child.stdin.write(
        `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } })}\n`,
      )
    } catch (cause) {
      done({ ok: false, text: `无法向 CodeBuddy CLI 写入提示：${cause.message}。` })
    }
  })
}
