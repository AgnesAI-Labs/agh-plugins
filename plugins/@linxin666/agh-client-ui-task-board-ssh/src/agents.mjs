/**
 * Agent command templates. The remote CLI reads the prompt from stdin, which
 * avoids the argument-size ceiling for a long card prompt.
 */
export const AGENT_KINDS = ['dsh', 'claude', 'codex', 'custom']

export const DEFAULT_TEMPLATES = Object.freeze({
  dsh: 'dsh headless --json --permission-mode danger-full-access - < {prompt_file}',
  claude: 'claude -p --output-format stream-json --verbose --dangerously-skip-permissions < {prompt_file}',
  codex: 'codex exec --json --sandbox danger-full-access --skip-git-repo-check < {prompt_file}',
})

export const RESUME_TEMPLATES = Object.freeze({
  dsh: 'dsh headless --json --permission-mode danger-full-access --session-id {session} - < {prompt_file}',
  claude: 'claude -p --output-format stream-json --verbose --dangerously-skip-permissions --resume {session} < {prompt_file}',
  codex: 'codex exec --json --sandbox danger-full-access --skip-git-repo-check resume {session} < {prompt_file}',
})

export const TEMPLATE_PLACEHOLDERS = ['prompt_file', 'cwd', 'session']

export function isAgentKind(value) {
  return typeof value === 'string' && AGENT_KINDS.includes(value)
}

/**
 * A custom template is the only path that runs a command the card chose, so it
 * must reference the prompt file and use nothing but the known placeholders.
 */
export function validateTemplate(template) {
  if (typeof template !== 'string' || template.trim() === '') {
    return { ok: false, message: 'command is empty' }
  }
  if (!template.includes('{prompt_file}')) {
    return { ok: false, message: 'the command must reference {prompt_file}' }
  }
  for (const match of template.matchAll(/\{([^}]*)\}/g)) {
    if (!TEMPLATE_PLACEHOLDERS.includes(match[1])) {
      return { ok: false, message: `unknown placeholder {${match[1]}}; use {prompt_file}, {cwd} or {session}` }
    }
  }
  if (/[\u0000-\u001f]/.test(template)) {
    return { ok: false, message: 'command may not contain control characters or newlines' }
  }
  return { ok: true }
}

/**
 * Values substituted into a template are shell-quoted here, never by the caller.
 */
export function renderTemplate(template, values, quote) {
  return template.replace(/\{(prompt_file|cwd|session)\}/g, (_match, name) => quote(values[name] ?? ''))
}

export function templateFor(kind, override) {
  if (typeof override === 'string' && override.trim() !== '') return override.trim()
  return DEFAULT_TEMPLATES[kind] ?? null
}
