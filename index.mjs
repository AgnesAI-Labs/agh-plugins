/* Agency experts — host half.
 *
 * Upstream this plugin registered ten model tools on a harness that also exposed a `subagents`
 * service and a web client: `summon_expert` started a child agent whose persona was the expert
 * markdown, `summon_expert_team` ran a coordinator that delegated to several children,
 * `propose_*` / `open_*_editor` staged custom experts and teams for confirmation, and the
 * settings tab enabled or disabled every expert.
 *
 * Agnes Harness plugins get `tools` and `skills` instead of a `subagents` service or a web
 * client, so the conversion keeps the durable contract:
 *
 *   - the same 331 expert personas and the five built-in expert teams, bundled as JSON;
 *   - browse, inspect and search tools that stay read-only;
 *   - summon tools that return a complete delegation briefing (persona + task + hand-off
 *     instructions) so the calling model can start the child with its own subagent tool;
 *   - team tools that return the per-team coordinator prompt (coordinatorTemplateId, with
 *     preparation material, member hand-off, review checklist and synthesis) plus one
 *     assignment block per member;
 *   - the same create-with-AI authoring flow: propose_* stages a validated draft and renders a
 *     preview, open_*_editor saves the confirmed draft as a custom expert/team;
 *   - the same enable/disable gating: every expert starts disabled and becomes summonable only
 *     after it is enabled;
 *   - four locales (zh, en, es, pt) for every tool, briefing and preview;
 *   - one bundled skill describing the summon workflow.
 *
 * Every surface is local: nothing here touches the network, and a missing or unreadable data
 * file returns readable error text instead of throwing. Custom experts, teams and the enabled
 * sets live in a plugin-owned JSON store (AGH_AGENCY_DATA_DIR or a temporary directory), never
 * in AGH_HOME.
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const Kind = Symbol.for('TypeBox.Kind')
const here = dirname(fileURLToPath(import.meta.url))

const str = (options = {}) => ({ [Kind]: 'String', type: 'string', ...options })
const num = (options = {}) => ({ [Kind]: 'Number', type: 'number', ...options })
const bool = (options = {}) => ({ [Kind]: 'Boolean', type: 'boolean', ...options })
const arr = (items, options = {}) => ({ [Kind]: 'Array', type: 'array', items, ...options })
const obj = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const EMPTY = obj({})
const LOCALES = ['zh', 'en', 'es', 'pt']
const COORDINATOR_TEMPLATE_IDS = ['general', 'product', 'technical', 'content', 'data', 'research']
const LOCALE = str({ enum: LOCALES, description: 'Persona and briefing language: zh, en, es or pt. Defaults to zh.' })

const dataCache = new Map()

function readData(name) {
  if (dataCache.has(name)) return dataCache.get(name)
  let value = null
  try {
    value = JSON.parse(readFileSync(join(here, 'data', name), 'utf8'))
  } catch {
    value = null
  }
  dataCache.set(name, value)
  return value
}

function loadRoster() {
  const data = readData('roster.json')
  return data && Array.isArray(data.experts) ? data.experts : null
}

function loadTeams() {
  const data = readData('teams.json')
  return data && Array.isArray(data.teams) ? data.teams : null
}

function loadPrompts() {
  const data = readData('team-prompts.json')
  return data && typeof data === 'object' ? data : null
}

function loadDivisions() {
  const data = readData('divisions.json')
  return data && Array.isArray(data.divisions) ? data.divisions : null
}

function text(value) {
  return { content: [{ type: 'text', text: value }] }
}

function failure(value) {
  return { content: [{ type: 'text', text: value }], isError: true }
}

function normalize(value) {
  return String(value ?? '').trim().toLowerCase()
}

function normalizeLocale(value) {
  const tag = normalize(value)
  const [language] = tag.split('-')
  return LOCALES.includes(language) ? language : 'zh'
}

function personaLocale(locale) {
  return locale === 'zh' ? 'zh' : 'en'
}

// ---------------------------------------------------------------------------
// Plugin-owned state: custom experts, custom teams, enabled sets, drafts.
// ---------------------------------------------------------------------------

const STATE_VERSION = 1

function storeDir() {
  const explicit = typeof process.env.AGH_AGENCY_DATA_DIR === 'string' ? process.env.AGH_AGENCY_DATA_DIR.trim() : ''
  if (explicit !== '') return explicit
  // Only the plugin's own data directory; never the AGH installation home.
  return join(tmpdir(), 'agh-agency-agents')
}

function statePath() {
  return join(storeDir(), 'state.json')
}

let stateCache = null

function emptyState() {
  return {
    version: STATE_VERSION,
    enabled: [],
    enabledTeams: [],
    customExperts: [],
    customTeams: [],
    drafts: [],
  }
}

function loadState() {
  if (stateCache !== null) return stateCache
  try {
    const parsed = JSON.parse(readFileSync(statePath(), 'utf8'))
    stateCache = {
      ...emptyState(),
      ...parsed,
      enabled: Array.isArray(parsed.enabled) ? parsed.enabled : [],
      enabledTeams: Array.isArray(parsed.enabledTeams) ? parsed.enabledTeams : [],
      customExperts: Array.isArray(parsed.customExperts) ? parsed.customExperts : [],
      customTeams: Array.isArray(parsed.customTeams) ? parsed.customTeams : [],
      drafts: Array.isArray(parsed.drafts) ? parsed.drafts : [],
    }
  } catch {
    stateCache = emptyState()
  }
  return stateCache
}

/** Atomic write; a failure keeps the in-memory state and is reported by the caller. */
function saveState() {
  const state = loadState()
  try {
    mkdirSync(storeDir(), { recursive: true })
    const target = statePath()
    const tmp = `${target}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    renameSync(tmp, target)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

function customExperts() {
  return loadState().customExperts.map((expert) => ({ ...expert, custom: true }))
}

function allExperts() {
  return [...(loadRoster() || []), ...customExperts()]
}

function enabledSet() {
  return new Set(loadState().enabled)
}

function allTeams() {
  return [...(loadTeams() || []), ...loadState().customTeams.map((team) => ({ ...team, builtin: false }))]
}

function enabledTeamSet() {
  return new Set(loadState().enabledTeams)
}

function pickExpert(experts, wanted) {
  const needle = normalize(wanted)
  if (!needle) return null
  return (
    experts.find((expert) => normalize(expert.id) === needle) ||
    experts.find((expert) => normalize(expert.name) === needle) ||
    experts.find((expert) => normalize(expert.nameZh) === needle) ||
    experts.find((expert) => normalize(expert.id).replace(/^[a-z]+-/, '') === needle) ||
    experts.find((expert) => normalize(expert.id).includes(needle) || normalize(expert.name).includes(needle)) ||
    null
  )
}

function pickTeam(teams, wanted) {
  const needle = normalize(wanted)
  if (!needle) return null
  return (
    teams.find((team) => normalize(team.id) === needle) ||
    teams.find((team) => normalize(team.name) === needle) ||
    teams.find((team) => normalize(team.nameEn) === needle) ||
    null
  )
}

function personaOf(expert, locale) {
  return (personaLocale(locale) === 'zh' && expert.personaZh) || expert.persona || expert.prompt || ''
}

function displayName(expert, locale) {
  if (locale === 'zh') return expert.nameZh || expert.name || expert.id
  return expert.name || expert.nameZh || expert.id
}

function descriptionOf(expert, locale) {
  if (locale === 'zh') return expert.descriptionZh || expert.description || expert.descriptionEn || ''
  return expert.description || expert.descriptionEn || expert.descriptionZh || ''
}

function describeExpertLine(expert, locale) {
  const summary = descriptionOf(expert, locale)
  const custom = expert.custom ? ' [custom]' : ''
  const head = `${expert.emoji ? `${expert.emoji} ` : ''}${displayName(expert, locale)} (${expert.id})${custom}`
  return `${head} — ${summary}`
}

// ---------------------------------------------------------------------------
// Localized copy for every tool and briefing.
// ---------------------------------------------------------------------------

const COPY = {
  zh: {
    browse: '请先用 agency_list_experts 查看已启用的专家，必要时用 agency_set_experts_enabled 启用专家。',
    noMatch: '没有匹配的专家。',
    noEnabled: '当前没有已启用的专家。专家默认全部停用，请先用 agency_set_experts_enabled 启用（可传 experts: ["all"] 一次性启用全部 331 位专家）。',
    disabled: '专家「%s」尚未启用，无法召唤。请先调用 agency_set_experts_enabled 启用。',
    taskRequired: '请提供要派发的任务内容。',
    teamRequired: '请提供专家团要处理的任务。',
    noTeam: '未找到专家团「%s」。可选：%s。',
    teamDisabled: '专家团「%s」尚未启用，无法召唤。请先调用 agency_set_teams_enabled 启用。',
    persona: '### 人格设定（作为子代理提示词前缀）',
    task: '### 任务',
    howto:
      '在宿主 subagent 工具中新建一个子代理：把「人格设定」段落作为提示词前缀，把「任务」段落作为任务正文，然后等待该子代理返回结果。不要把专家人格套到当前会话上。',
    coordinator: '## 主理人规则',
    goal: '**目标**',
    constraints: '**共同约束**',
    delivery: '**交付要求**',
    tags: '**标签**',
    members: '## 成员分工',
    examples: '## 任务示例',
    recommend: '推荐 %d 位专家：',
    noRecommend: '没有专家与任务描述匹配。',
    enabled: '已启用 %d 位专家。',
    disabledMsg: '已停用 %d 位专家。',
    teamEnabled: '已启用 %d 个专家团。',
    teamDisabled: '已停用 %d 个专家团。',
    proposeExpert: '### 🧩 专家草案：%s',
    proposeTeam: '### 👥 专家团草案：%s',
    previewHelp: '确认前请核对名称、分类、成员与提示词。确认后调用 %s 保存并启用。',
    draftMissing: '找不到待确认的草案，或该草案已经保存。请重新调用 propose_* 生成草案。',
    savedExpert: '已保存并启用自定义专家「%s」（%s）。',
    savedTeam: '已保存并启用自定义专家团「%s」（%s），并同步启用其成员。',
    invalid: '草案校验失败：%s',
    persistFailed: '保存失败：%s',
    emptyRoster: '内置专家名册 data/roster.json 缺失或不可读。',
    emptyTeams: '内置专家团 data/teams.json 缺失或不可读。',
    unknownDivision: '未知分类「%s」。可选：%s。',
    memberUnknown: '成员「%s」不在专家库中。',
  },
  en: {
    browse: 'Browse the enabled roster with agency_list_experts first, and enable experts with agency_set_experts_enabled when needed.',
    noMatch: 'No expert matched the request.',
    noEnabled: 'No expert is enabled yet. Every expert starts disabled; call agency_set_experts_enabled (experts: ["all"] enables all 331) first.',
    disabled: 'Expert "%s" is disabled and cannot be summoned. Enable it with agency_set_experts_enabled first.',
    taskRequired: 'Provide the task to delegate.',
    teamRequired: 'Provide the task for the team.',
    noTeam: 'No team matched "%s". Available: %s.',
    teamDisabled: 'Team "%s" is disabled and cannot be summoned. Enable it with agency_set_teams_enabled first.',
    persona: '### Persona (pass this text as the child prompt prefix)',
    task: '### Task',
    howto:
      'Start one child agent with the host subagent tool: use the "Persona" section as the prompt prefix and the "Task" section as the task body, then wait for that child to report back. Do not replace the current session persona.',
    coordinator: '## Coordinator policy',
    goal: '**Goal**',
    constraints: '**Constraints**',
    delivery: '**Delivery requirements**',
    tags: '**Tags**',
    members: '## Member assignments',
    examples: '## Example tasks',
    recommend: 'Recommended %d experts for the task:',
    noRecommend: 'No expert matched the task text.',
    enabled: 'Enabled %d experts.',
    disabledMsg: 'Disabled %d experts.',
    teamEnabled: 'Enabled %d expert teams.',
    teamDisabled: 'Disabled %d expert teams.',
    proposeExpert: '### 🧩 Expert draft: %s',
    proposeTeam: '### 👥 Expert team draft: %s',
    previewHelp: 'Review the name, division, members and prompt. When confirmed, call %s to save and enable it.',
    draftMissing: 'No pending draft with that id, or it was already saved. Call propose_* again to create one.',
    savedExpert: 'Saved and enabled the custom expert "%s" (%s).',
    savedTeam: 'Saved and enabled the custom expert team "%s" (%s) and enabled its members.',
    invalid: 'Draft validation failed: %s',
    persistFailed: 'Could not save: %s',
    emptyRoster: 'The bundled expert roster (data/roster.json) is missing or unreadable.',
    emptyTeams: 'The bundled expert teams (data/teams.json) are missing or unreadable.',
    unknownDivision: 'Unknown division "%s". Available: %s.',
    memberUnknown: 'Member "%s" is not in the expert library.',
  },
  es: {
    browse: 'Primero consulta el catálogo habilitado con agency_list_experts y activa expertos con agency_set_experts_enabled.',
    noMatch: 'Ningún experto coincide con la solicitud.',
    noEnabled: 'Todavía no hay expertos habilitados. Todos empiezan deshabilitados; llama a agency_set_experts_enabled (experts: ["all"] habilita los 331).',
    disabled: 'El experto "%s" está deshabilitado. Actívalo con agency_set_experts_enabled.',
    taskRequired: 'Indica la tarea que se va a delegar.',
    teamRequired: 'Indica la tarea del equipo.',
    noTeam: 'No se encontró el equipo "%s". Disponibles: %s.',
    teamDisabled: 'El equipo "%s" está deshabilitado. Actívalo con agency_set_teams_enabled.',
    persona: '### Persona (prefijo del prompt del subagente)',
    task: '### Tarea',
    howto: 'Crea un subagente con la herramienta de subagentes del host: usa la sección "Persona" como prefijo y la sección "Tarea" como cuerpo, y espera su informe. No sustituyas la persona de la sesión actual.',
    coordinator: '## Reglas de coordinación',
    goal: '**Objetivo**',
    constraints: '**Restricciones**',
    delivery: '**Entregables**',
    tags: '**Etiquetas**',
    members: '## Asignaciones de los miembros',
    examples: '## Tareas de ejemplo',
    recommend: 'Se recomiendan %d expertos:',
    noRecommend: 'Ningún experto coincide con la tarea.',
    enabled: 'Se habilitaron %d expertos.',
    disabledMsg: 'Se deshabilitaron %d expertos.',
    teamEnabled: 'Se habilitaron %d equipos.',
    teamDisabled: 'Se deshabilitaron %d equipos.',
    proposeExpert: '### 🧩 Borrador de experto: %s',
    proposeTeam: '### 👥 Borrador de equipo: %s',
    previewHelp: 'Revisa el nombre, la categoría, los miembros y el prompt. Cuando lo confirmes, llama a %s para guardarlo y habilitarlo.',
    draftMissing: 'No hay un borrador pendiente con ese id o ya se guardó. Vuelve a llamar a propose_*.',
    savedExpert: 'Se guardó y habilitó el experto personalizado "%s" (%s).',
    savedTeam: 'Se guardó y habilitó el equipo personalizado "%s" (%s) y sus miembros.',
    invalid: 'La validación del borrador falló: %s',
    persistFailed: 'No se pudo guardar: %s',
    emptyRoster: 'Falta el catálogo de expertos (data/roster.json) o no se puede leer.',
    emptyTeams: 'Faltan los equipos (data/teams.json) o no se pueden leer.',
    unknownDivision: 'Categoría desconocida "%s". Disponibles: %s.',
    memberUnknown: 'El miembro "%s" no existe en la biblioteca.',
  },
  pt: {
    browse: 'Primeiro consulte o catálogo habilitado com agency_list_experts e habilite especialistas com agency_set_experts_enabled.',
    noMatch: 'Nenhum especialista corresponde ao pedido.',
    noEnabled: 'Ainda não há especialistas habilitados. Todos começam desabilitados; chame agency_set_experts_enabled (experts: ["all"] habilita os 331).',
    disabled: 'O especialista "%s" está desabilitado. Habilite-o com agency_set_experts_enabled.',
    taskRequired: 'Informe a tarefa a delegar.',
    teamRequired: 'Informe a tarefa da equipe.',
    noTeam: 'Equipe "%s" não encontrada. Disponíveis: %s.',
    teamDisabled: 'A equipe "%s" está desabilitada. Habilite-a com agency_set_teams_enabled.',
    persona: '### Persona (prefixo do prompt do subagente)',
    task: '### Tarefa',
    howto: 'Crie um subagente com a ferramenta de subagentes do host: use a seção "Persona" como prefixo e a seção "Tarefa" como corpo, e aguarde o relatório. Não substitua a persona da sessão atual.',
    coordinator: '## Regras de coordenação',
    goal: '**Objetivo**',
    constraints: '**Restrições**',
    delivery: '**Entregáveis**',
    tags: '**Etiquetas**',
    members: '## Atribuições dos membros',
    examples: '## Tarefas de exemplo',
    recommend: 'Recomendados %d especialistas:',
    noRecommend: 'Nenhum especialista corresponde à tarefa.',
    enabled: 'Habilitados %d especialistas.',
    disabledMsg: 'Desabilitados %d especialistas.',
    teamEnabled: 'Habilitadas %d equipes.',
    teamDisabled: 'Desabilitadas %d equipes.',
    proposeExpert: '### 🧩 Rascunho de especialista: %s',
    proposeTeam: '### 👥 Rascunho de equipe: %s',
    previewHelp: 'Revise o nome, a categoria, os membros e o prompt. Após confirmar, chame %s para salvar e habilitar.',
    draftMissing: 'Nenhum rascunho pendente com esse id ou ele já foi salvo. Chame propose_* novamente.',
    savedExpert: 'Especialista personalizado "%s" (%s) salvo e habilitado.',
    savedTeam: 'Equipe personalizada "%s" (%s) salva e habilitada, com seus membros.',
    invalid: 'Falha na validação do rascunho: %s',
    persistFailed: 'Não foi possível salvar: %s',
    emptyRoster: 'O catálogo de especialistas (data/roster.json) está ausente ou ilegível.',
    emptyTeams: 'As equipes (data/teams.json) estão ausentes ou ilegíveis.',
    unknownDivision: 'Categoria desconhecida "%s". Disponíveis: %s.',
    memberUnknown: 'O membro "%s" não existe na biblioteca.',
  },
}

function copy(locale) {
  return COPY[locale] || COPY.zh
}

function format(template, ...values) {
  let index = 0
  return String(template).replace(/%[sd]/g, () => String(values[index++]))
}

// ---------------------------------------------------------------------------
// Briefings.
// ---------------------------------------------------------------------------

function handoffBlock(expert, task, locale) {
  const t = copy(locale)
  return [
    `## ${displayName(expert, locale)} (${expert.id} · ${expert.division})`,
    '',
    t.persona,
    '',
    personaOf(expert, locale) || '_(persona text unavailable)_',
    '',
    t.task,
    '',
    task,
    '',
    '---',
    t.howto,
  ].join('\n')
}

function coordinatorPrompt(team, locale) {
  const custom = typeof team.coordinatorPrompt === 'string' ? team.coordinatorPrompt.trim() : ''
  if (team.coordinatorMode === 'custom' && custom !== '') return custom
  const prompts = loadPrompts()
  const catalog = prompts && (prompts[locale] || prompts.en)
  const id = COORDINATOR_TEMPLATE_IDS.includes(team.coordinatorTemplateId) ? team.coordinatorTemplateId : 'general'
  return (catalog && (catalog[id] || catalog.general)) || ''
}

function teamBriefing(team, task, locale) {
  const t = copy(locale)
  const experts = allExperts()
  const lines = [`# ${team.name} (${team.id})`, '', team.description || '', '']
  if (team.goal) lines.push(`${t.goal} — ${team.goal}`, '')
  if (team.constraints) lines.push(`${t.constraints} — ${team.constraints}`, '')
  if (team.deliveryRequirements) lines.push(`${t.delivery} — ${team.deliveryRequirements}`, '')
  if (Array.isArray(team.tags) && team.tags.length) lines.push(`${t.tags} — ${team.tags.join(' · ')}`, '')
  const policy = coordinatorPrompt(team, locale)
  if (policy) {
    lines.push(t.coordinator, '', policy, '')
  }
  lines.push(t.task, '', task, '', t.members, '')
  for (const member of team.members || []) {
    const expert = experts.find((item) => item.id === member.expertSlug)
    lines.push(`### ${expert ? displayName(expert, locale) : member.expertSlug} — ${member.duty}`, '')
    lines.push(`- Expert id: \`${member.expertSlug}\``)
    if (expert) {
      lines.push(`- Division: ${expert.division}`)
      lines.push(`- Persona: agency_get_expert({"expert":"${expert.id}"})`)
    }
    lines.push('', member.instructions || '', '')
  }
  if (Array.isArray(team.examples) && team.examples.length) {
    lines.push(t.examples, '')
    for (const example of team.examples) lines.push(`- ${example}`)
    lines.push('')
  }
  return lines.join('\n')
}

const READ_META = Object.freeze({
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
  replay: 'safe',
})

const WRITE_META = Object.freeze({
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  isOpenWorld: false,
  replay: 'never',
})

function requireRoster(locale) {
  if (!loadRoster()) return failure(copy(locale).emptyRoster)
  return null
}

function requireTeams(locale) {
  if (!loadTeams()) return failure(copy(locale).emptyTeams)
  return null
}

function enabledExperts(locale) {
  const enabled = enabledSet()
  return allExperts().filter((expert) => enabled.has(expert.id))
}

function resolveDraft(kind, proposalId) {
  const drafts = loadState().drafts.filter((draft) => draft.kind === kind && !draft.confirmed)
  if (!proposalId) return drafts.length ? drafts[drafts.length - 1] : null
  return drafts.find((draft) => draft.id === proposalId) || null
}

function saveDraft(kind, data) {
  const state = loadState()
  const id = `prop-${randomUUID()}`
  state.drafts.push({ id, kind, data, createdAt: new Date().toISOString(), confirmed: false })
  const error = saveState()
  return { id, error }
}

function expertPreview(expert, locale, proposalId) {
  const t = copy(locale)
  return [
    format(t.proposeExpert, `${expert.emoji} ${expert.name}`),
    '',
    `- Division: \`${expert.division}\``,
    `- Description: ${expert.description}`,
    `- Proposal: \`${proposalId}\``,
    '',
    '<details>',
    '<summary>Prompt</summary>',
    '',
    '```markdown',
    expert.prompt,
    '```',
    '</details>',
    '',
    format(t.previewHelp, '`agency_open_custom_expert_editor`'),
  ].join('\n')
}

function teamPreview(team, members, locale, proposalId) {
  const t = copy(locale)
  const lines = [
    format(t.proposeTeam, team.name),
    '',
    `- Description: ${team.description}`,
    `- Goal: ${team.goal}`,
    `- Delivery: ${team.deliveryRequirements}`,
    `- Coordinator template: \`${team.coordinatorTemplateId}\``,
    `- Proposal: \`${proposalId}\``,
    '',
    t.members,
    '',
  ]
  for (const member of members) {
    lines.push(`- ${member.emoji ? `${member.emoji} ` : ''}${displayName(member, locale)} (\`${member.id}\`) — ${member.duty}`)
    lines.push(`  - ${member.instructions}`)
  }
  lines.push('', format(t.previewHelp, '`agency_open_expert_team_editor`'))
  return lines.join('\n')
}

function validateExpertDraft(args, locale) {
  const t = copy(locale)
  const name = String(args.name ?? '').trim()
  const description = String(args.description ?? '').trim()
  const division = String(args.division ?? '').trim()
  const prompt = String(args.prompt ?? '').trim()
  const emoji = String(args.emoji ?? '🧩').trim() || '🧩'
  if (!name || name.length > 40 || /[@\r\n\u0000-\u001f\u007f]/u.test(name)) return { error: format(t.invalid, 'name') }
  if (!description || description.length > 160) return { error: format(t.invalid, 'description') }
  const divisions = loadDivisions()
  if (!divisions) return { error: t.emptyRoster }
  if (!divisions.includes(division)) return { error: format(t.unknownDivision, division, divisions.join(', ')) }
  if (!prompt || prompt.length > 20000) return { error: format(t.invalid, 'prompt') }
  return { value: { name, description, division, prompt, emoji, avatar: 0, slug: `custom-${randomUUID()}` } }
}

function validateTeamDraft(args, locale) {
  const t = copy(locale)
  const experts = allExperts()
  const name = String(args.name ?? '').trim()
  const description = String(args.description ?? '').trim()
  const goal = String(args.goal ?? '').trim()
  const deliveryRequirements = String(args.deliveryRequirements ?? '').trim()
  const constraints = String(args.constraints ?? '').trim()
  const tags = Array.isArray(args.tags) ? args.tags.map(String).map((tag) => tag.trim()).filter(Boolean).slice(0, 3) : []
  const examples = Array.isArray(args.examples) ? args.examples.map(String).map((item) => item.trim()).filter(Boolean).slice(0, 3) : []
  const coordinatorTemplateId = COORDINATOR_TEMPLATE_IDS.includes(String(args.coordinatorTemplateId))
    ? String(args.coordinatorTemplateId)
    : 'general'
  if (!name || name.length > 40 || /[@\r\n\u0000-\u001f]/u.test(name)) return { error: format(t.invalid, 'name') }
  if (!description || description.length > 160) return { error: format(t.invalid, 'description') }
  if (!goal || goal.length > 2000) return { error: format(t.invalid, 'goal') }
  if (!deliveryRequirements || deliveryRequirements.length > 2000) return { error: format(t.invalid, 'deliveryRequirements') }
  if (constraints.length > 2000) return { error: format(t.invalid, 'constraints') }
  if (tags.some((tag) => tag.length > 16)) return { error: format(t.invalid, 'tags') }
  if (examples.length < 1 || examples.some((item) => item.length > 1000)) return { error: format(t.invalid, 'examples') }
  const rawMembers = Array.isArray(args.members) ? args.members : []
  if (rawMembers.length < 2 || rawMembers.length > 8) return { error: format(t.invalid, 'members') }
  const members = []
  for (const raw of rawMembers) {
    const wanted = String(raw && raw.expertSlug ? raw.expertSlug : '').trim()
    const expert = pickExpert(experts, wanted)
    if (!expert) return { error: format(t.memberUnknown, wanted) }
    const duty = String(raw.duty ?? '').trim()
    const instructions = String(raw.instructions ?? '').trim()
    if (!duty || duty.length > 100 || !instructions || instructions.length > 2000) return { error: format(t.invalid, 'members') }
    if (members.some((member) => member.expertSlug === expert.id)) return { error: format(t.invalid, 'members (duplicate)') }
    members.push({ expertSlug: expert.id, duty, instructions })
  }
  return {
    value: {
      id: `team-custom-${randomUUID()}`,
      builtin: false,
      name,
      description,
      tags,
      goal,
      constraints,
      deliveryRequirements,
      members,
      examples,
      coordinatorMode: 'template',
      coordinatorTemplateId,
      coordinatorTemplateVersion: 1,
      coordinatorPrompt: '',
    },
  }
}

function buildTools() {
  return [
    {
      name: 'agency_list_experts',
      description:
        'List the expert roster grouped by division. With status "enabled" (default) only enabled experts are shown; status "all" also lists disabled experts. Filter by division, a free-text query, and a per-division limit. Read-only.',
      parameters: obj({
        division: str({ description: 'Division id such as engineering, design, security, product.' }),
        query: str({ description: 'Free-text match over expert id, name and description.' }),
        locale: LOCALE,
        limit: num({ description: 'Maximum number of experts to print per division, 1-50.' }),
        status: str({ enum: ['enabled', 'all'], description: 'enabled (default) or all.' }),
      }),
      meta: { ...READ_META },
      async execute(args) {
        const missing = requireRoster(normalizeLocale(args && args.locale))
        if (missing) return missing
        const locale = normalizeLocale(args && args.locale)
        const t = copy(locale)
        const roster = allExperts()
        const enabled = enabledSet()
        const showAll = normalize(args && args.status) === 'all'
        const division = normalize(args && args.division)
        const query = normalize(args && args.query)
        const limit = Math.min(50, Math.max(1, Number(args && args.limit) || 50))

        let selected = showAll ? roster : roster.filter((expert) => enabled.has(expert.id))
        if (division) selected = selected.filter((expert) => normalize(expert.division) === division)
        if (query) {
          selected = selected.filter((expert) =>
            [expert.id, expert.name, expert.nameZh, expert.description, expert.descriptionEn, expert.descriptionZh]
              .some((field) => normalize(field).includes(query)),
          )
        }
        if (!selected.length) {
          return failure(`${t.noMatch} ${showAll ? '' : t.noEnabled}`.trim())
        }

        const byDivision = new Map()
        for (const expert of selected) {
          if (!byDivision.has(expert.division)) byDivision.set(expert.division, [])
          byDivision.get(expert.division).push(expert)
        }

        const lines = [
          `${roster.length} experts bundled, ${selected.length} shown, ${byDivision.size} divisions, ${enabled.size} enabled.`,
          '',
        ]
        for (const [name, group] of [...byDivision.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
          lines.push(`## ${name} (${group.length})`)
          for (const expert of group.slice(0, limit)) lines.push(`- ${describeExpertLine(expert, locale)}`)
          if (group.length > limit) lines.push(`- … ${group.length - limit} more in this division`)
          lines.push('')
        }
        lines.push('Read a full persona with agency_get_expert; delegate with agency_summon_expert; enable experts with agency_set_experts_enabled.')
        return text(lines.join('\n'))
      },
    },
    {
      name: 'agency_get_expert',
      description:
        'Return one expert: division, description, vibe and the full persona text that should prefix a child agent prompt. Read-only.',
      parameters: obj({ expert: str({ description: 'Expert id or name, for example engineering-software-architect.' }), locale: LOCALE }, [
        'expert',
      ]),
      meta: { ...READ_META },
      async execute(args) {
        const missing = requireRoster(normalizeLocale(args && args.locale))
        if (missing) return missing
        const locale = normalizeLocale(args && args.locale)
        const t = copy(locale)
        const expert = pickExpert(allExperts(), args && args.expert)
        if (!expert) return failure(`${format(t.noMatch, args && args.expert)} ${t.browse}`)
        const lines = [
          `# ${displayName(expert, locale)} (${expert.id})`,
          '',
          `- Division: ${expert.division}`,
          `- Description: ${descriptionOf(expert, locale)}`,
        ]
        if (expert.descriptionEn && locale !== 'en') lines.push(`- Description (en): ${expert.descriptionEn}`)
        if (expert.vibe) lines.push(`- Vibe: ${expert.vibe}`)
        lines.push('', '## Persona', '', personaOf(expert, locale) || '_(persona text unavailable)_')
        return text(lines.join('\n'))
      },
    },
    {
      name: 'agency_summon_expert',
      description:
        'Build a delegation briefing for one enabled expert: the persona, the task and the exact hand-off. Read-only — it returns text; start the child with your own subagent tool.',
      parameters: obj(
        {
          expert: str({ description: 'Expert id or name to summon.' }),
          task: str({ description: 'The task to delegate, in full sentences.' }),
          locale: LOCALE,
        },
        ['expert', 'task'],
      ),
      meta: { ...READ_META },
      async execute(args) {
        const missing = requireRoster(normalizeLocale(args && args.locale))
        if (missing) return missing
        const locale = normalizeLocale(args && args.locale)
        const t = copy(locale)
        const task = String((args && args.task) || '').trim()
        if (!task) return failure(t.taskRequired)
        const expert = pickExpert(allExperts(), args && args.expert)
        if (!expert) return failure(`${format(t.noMatch, args && args.expert)} ${t.browse}`)
        if (!enabledSet().has(expert.id)) return failure(format(t.disabled, displayName(expert, locale)))
        return text(handoffBlock(expert, task, locale))
      },
    },
    {
      name: 'agency_summon_experts',
      description:
        'Build one delegation briefing per enabled expert for a batch of two to eight experts working on the same task. Read-only.',
      parameters: obj(
        {
          experts: arr(str({ description: 'Expert id or name.' }), { description: 'Two to eight experts.' }),
          task: str({ description: 'The shared task to delegate.' }),
          locale: LOCALE,
        },
        ['experts', 'task'],
      ),
      meta: { ...READ_META },
      async execute(args) {
        const missing = requireRoster(normalizeLocale(args && args.locale))
        if (missing) return missing
        const locale = normalizeLocale(args && args.locale)
        const t = copy(locale)
        const task = String((args && args.task) || '').trim()
        const wanted = Array.isArray(args && args.experts) ? args.experts.filter((item) => normalize(item)) : []
        if (!task) return failure(t.taskRequired)
        if (wanted.length < 1) return failure(t.noMatch)
        if (wanted.length > 8) return failure(format(t.invalid, 'at most 8 experts per call'))

        const resolved = []
        for (const item of wanted) {
          const expert = pickExpert(allExperts(), item)
          if (!expert) return failure(`${format(t.noMatch, item)} ${t.browse}`)
          if (!enabledSet().has(expert.id)) return failure(format(t.disabled, displayName(expert, locale)))
          if (!resolved.some((entry) => entry.id === expert.id)) resolved.push(expert)
        }
        const blocks = resolved.map((expert, index) => `_Assignment ${index + 1} of ${resolved.length}_\n\n${handoffBlock(expert, task, locale)}`)
        const header = `Start one independent child agent per expert (${resolved.length} children), then merge their findings and attribute each judgement.`
        return text([header, '', ...blocks].join('\n\n'))
      },
    },
    {
      name: 'agency_list_teams',
      description: 'List the built-in and custom expert teams with goal, tags, coordinator template and member ids. Read-only.',
      parameters: obj({ locale: LOCALE }),
      meta: { ...READ_META },
      async execute(args) {
        const locale = normalizeLocale(args && args.locale)
        const missing = requireTeams(locale)
        if (missing) return missing
        const teams = allTeams()
        const enabled = enabledTeamSet()
        const lines = [`${teams.length} expert teams bundled; ${enabled.size} enabled.`, '']
        for (const team of teams) {
          lines.push(`## ${team.name} (${team.id})${enabled.has(team.id) ? '' : ' [disabled]'}`)
          lines.push('')
          lines.push(team.description || '')
          if (Array.isArray(team.tags) && team.tags.length) lines.push(`- Tags: ${team.tags.join(' · ')}`)
          lines.push(`- Coordinator template: ${team.coordinatorTemplateId || 'general'}`)
          lines.push(`- Members: ${(team.members || []).map((member) => member.expertSlug).join(', ')}`)
          lines.push('')
        }
        lines.push('Read one team in full with agency_get_team; delegate the whole team with agency_summon_team.')
        return text(lines.join('\n'))
      },
    },
    {
      name: 'agency_get_team',
      description:
        'Return one expert team with the goal, constraints, delivery requirements, coordinator policy and every member assignment. Read-only.',
      parameters: obj(
        { team: str({ description: 'Team id or name, for example team-technical or 技术方案评审团.' }), task: str({ description: 'Optional task to embed in the briefing.' }), locale: LOCALE },
        ['team'],
      ),
      meta: { ...READ_META },
      async execute(args) {
        const locale = normalizeLocale(args && args.locale)
        const missing = requireTeams(locale)
        if (missing) return missing
        const t = copy(locale)
        const teams = allTeams()
        const team = pickTeam(teams, args && args.team)
        if (!team) return failure(format(t.noTeam, args && args.team, teams.map((item) => item.id).join(', ')))
        const task = String((args && args.task) || '').trim() || '(task not supplied — describe the task when you delegate)'
        return text(teamBriefing(team, task, locale))
      },
    },
    {
      name: 'agency_summon_team',
      description:
        'Build the coordinator briefing for one expert team: goal, delivery rules, the per-team coordinator policy, the task and one assignment block per member. Read-only.',
      parameters: obj(
        {
          team: str({ description: 'Team id or name.' }),
          task: str({ description: 'The task the team should review or produce.' }),
          locale: LOCALE,
        },
        ['team', 'task'],
      ),
      meta: { ...READ_META },
      async execute(args) {
        const locale = normalizeLocale(args && args.locale)
        const missing = requireTeams(locale)
        if (missing) return missing
        const t = copy(locale)
        const task = String((args && args.task) || '').trim()
        if (!task) return failure(t.teamRequired)
        const teams = allTeams()
        const team = pickTeam(teams, args && args.team)
        if (!team) return failure(format(t.noTeam, args && args.team, teams.map((item) => item.id).join(', ')))
        if (!enabledTeamSet().has(team.id)) return failure(format(t.teamDisabled, displayName(team, locale)))
        return text(teamBriefing(team, task, locale))
      },
    },
    {
      name: 'agency_recommend_expert',
      description:
        'Recommend enabled experts for a task by scoring the task text against every expert description, name and division. Read-only.',
      parameters: obj(
        { task: str({ description: 'What the task is about, in a sentence or two.' }), limit: num({ description: 'How many experts to recommend, 1-8.' }), locale: LOCALE },
        ['task'],
      ),
      meta: { ...READ_META },
      async execute(args) {
        const missing = requireRoster(normalizeLocale(args && args.locale))
        if (missing) return missing
        const locale = normalizeLocale(args && args.locale)
        const t = copy(locale)
        const task = String((args && args.task) || '').trim()
        if (!task) return failure(t.taskRequired)
        const limit = Math.min(8, Math.max(1, Number(args && args.limit) || 3))
        const experts = enabledExperts(locale)
        if (!experts.length) return failure(t.noEnabled)
        const words = [...new Set(task.toLowerCase().split(/[^a-z0-9\u00e0-\u024f\u4e00-\u9fff]+/u).filter((word) => word.length > 2))]
        const ranked = experts
          .map((expert) => {
            const haystack = [expert.id, expert.name, expert.nameZh, expert.description, expert.descriptionEn, expert.descriptionZh, expert.division]
              .filter(Boolean)
              .join(' ')
              .toLowerCase()
            let score = 0
            for (const word of words) if (haystack.includes(word)) score += 1
            return { expert, score }
          })
          .filter((entry) => entry.score > 0)
          .sort((a, b) => b.score - a.score || a.expert.id.localeCompare(b.expert.id))
          .slice(0, limit)
        if (!ranked.length) return failure(t.noRecommend)
        const lines = [`${format(t.recommend, ranked.length)}`, '']
        for (const entry of ranked) lines.push(`- ${describeExpertLine(entry.expert, locale)} (score ${entry.score})`)
        lines.push('', 'Read a full persona with agency_get_expert, or delegate directly with agency_summon_expert.')
        return text(lines.join('\n'))
      },
    },
    {
      name: 'agency_set_experts_enabled',
      description:
        'Enable or disable experts (upstream default: all 331 disabled). Pass experts ["all"] to apply to the whole roster, or ids/names to change a subset. Writes the plugin-owned state file.',
      parameters: obj(
        {
          experts: arr(str({ description: 'Expert id, name, or "all".' }), { description: 'Expert ids/names, or ["all"].' }),
          enabled: bool({ description: 'true enables, false disables.' }),
          locale: LOCALE,
        },
        ['experts', 'enabled'],
      ),
      meta: { ...WRITE_META },
      async execute(args) {
        const locale = normalizeLocale(args && args.locale)
        const t = copy(locale)
        const missing = requireRoster(locale)
        if (missing) return missing
        const roster = allExperts()
        const wanted = Array.isArray(args && args.experts) ? args.experts.map(String) : []
        const all = wanted.some((item) => normalize(item) === 'all')
        const resolved = []
        for (const item of wanted) {
          if (normalize(item) === 'all') continue
          const expert = pickExpert(roster, item)
          if (!expert) return failure(`${format(t.noMatch, item)} ${t.browse}`)
          resolved.push(expert.id)
        }
        const state = loadState()
        const target = all ? roster.map((expert) => expert.id) : resolved
        if (args && args.enabled) {
          state.enabled = [...new Set([...state.enabled, ...target])]
        } else {
          const removing = new Set(target)
          state.enabled = state.enabled.filter((id) => !removing.has(id))
        }
        const error = saveState()
        if (error) return failure(format(t.persistFailed, error))
        return text(format(args && args.enabled ? t.enabled : t.disabledMsg, target.length))
      },
    },
    {
      name: 'agency_set_teams_enabled',
      description:
        'Enable or disable expert teams. Pass teams ["all"] to apply to every team, or team ids/names to change a subset. Writes the plugin-owned state file.',
      parameters: obj(
        {
          teams: arr(str({ description: 'Team id, name, or "all".' }), { description: 'Team ids/names, or ["all"].' }),
          enabled: bool({ description: 'true enables, false disables.' }),
          locale: LOCALE,
        },
        ['teams', 'enabled'],
      ),
      meta: { ...WRITE_META },
      async execute(args) {
        const locale = normalizeLocale(args && args.locale)
        const t = copy(locale)
        const missing = requireTeams(locale)
        if (missing) return missing
        const teams = allTeams()
        const wanted = Array.isArray(args && args.teams) ? args.teams.map(String) : []
        const all = wanted.some((item) => normalize(item) === 'all')
        const resolved = []
        for (const item of wanted) {
          if (normalize(item) === 'all') continue
          const team = pickTeam(teams, item)
          if (!team) return failure(format(t.noTeam, item, teams.map((entry) => entry.id).join(', ')))
          resolved.push(team.id)
        }
        const state = loadState()
        const target = all ? teams.map((team) => team.id) : resolved
        if (args && args.enabled) {
          state.enabledTeams = [...new Set([...state.enabledTeams, ...target])]
        } else {
          const removing = new Set(target)
          state.enabledTeams = state.enabledTeams.filter((id) => !removing.has(id))
        }
        const error = saveState()
        if (error) return failure(format(t.persistFailed, error))
        return text(format(args && args.enabled ? t.teamEnabled : t.teamDisabled, target.length))
      },
    },
    {
      name: 'agency_propose_custom_expert',
      description:
        'Design or update a custom expert draft. Generates a full preview and stores the draft WITHOUT saving it. Call this during ideation and iterative revisions; save it later with agency_open_custom_expert_editor after the user confirms.',
      parameters: obj(
        {
          name: str({ description: 'Expert name (1-40 chars), e.g. "Rust 并发安全专家".' }),
          division: str({ description: 'Division id; must be one of the bundled divisions.' }),
          description: str({ description: 'Short summary (1-160 chars) of expertise and scope.' }),
          prompt: str({ description: 'Complete system prompt (at least 1 char, at most 20000).' }),
          emoji: str({ description: 'Single emoji representing the expert (default: 🧩).' }),
          locale: LOCALE,
        },
        ['name', 'division', 'description', 'prompt'],
      ),
      meta: { ...WRITE_META },
      async execute(args) {
        const locale = normalizeLocale(args && args.locale)
        const validated = validateExpertDraft(args || {}, locale)
        if (validated.error) return failure(validated.error)
        const { id, error } = saveDraft('expert', validated.value)
        if (error) return failure(format(copy(locale).persistFailed, error))
        return text(expertPreview(validated.value, locale, id))
      },
    },
    {
      name: 'agency_open_custom_expert_editor',
      description:
        'Save and enable a proposed custom expert. Call this tool ONLY after the user has reviewed the draft preview in chat and explicitly confirms in their own language. Without proposalId it saves the latest pending expert draft.',
      parameters: obj({ proposalId: str({ description: 'Proposal id from agency_propose_custom_expert.' }), locale: LOCALE }),
      meta: { ...WRITE_META },
      async execute(args) {
        const locale = normalizeLocale(args && args.locale)
        const t = copy(locale)
        const draft = resolveDraft('expert', args && args.proposalId ? String(args.proposalId) : '')
        if (!draft) return failure(t.draftMissing)
        const state = loadState()
        const expert = { ...draft.data, custom: true }
        state.customExperts = [...state.customExperts.filter((item) => item.slug !== expert.slug), expert]
        state.enabled = [...new Set([...state.enabled, expert.slug])]
        draft.confirmed = true
        const error = saveState()
        if (error) return failure(format(t.persistFailed, error))
        return text(format(t.savedExpert, expert.name, expert.slug))
      },
    },
    {
      name: 'agency_propose_expert_team',
      description:
        'Assemble or update an expert team draft. Generates a full preview and stores the draft WITHOUT saving it. Call this during ideation and iterative revisions; save it later with agency_open_expert_team_editor after the user confirms.',
      parameters: obj(
        {
          name: str({ description: 'Team name (1-40 chars).' }),
          description: str({ description: 'Team description (1-160 chars).' }),
          tags: arr(str({ description: 'Tag.' }), { description: 'Tags (max 3).' }),
          goal: str({ description: 'Core mission goal.' }),
          deliveryRequirements: str({ description: 'Delivery and output criteria.' }),
          constraints: str({ description: 'General constraints.' }),
          examples: arr(str({ description: 'Trigger example.' }), { description: '1-3 trigger examples.' }),
          coordinatorTemplateId: str({ enum: COORDINATOR_TEMPLATE_IDS, description: 'Coordinator template: general, product, technical, content, data or research.' }),
          members: arr(obj({ expertSlug: str(), duty: str(), instructions: str() }, ['expertSlug', 'duty', 'instructions']), {
            description: 'Team members (2-8 experts). Each item has { expertSlug, duty, instructions, reason? }.',
          }),
          locale: LOCALE,
        },
        ['name', 'description', 'goal', 'deliveryRequirements', 'examples', 'members'],
      ),
      meta: { ...WRITE_META },
      async execute(args) {
        const locale = normalizeLocale(args && args.locale)
        const validated = validateTeamDraft(args || {}, locale)
        if (validated.error) return failure(validated.error)
        const { id, error } = saveDraft('team', validated.value)
        if (error) return failure(format(copy(locale).persistFailed, error))
        const members = validated.value.members.map((member) => allExperts().find((expert) => expert.id === member.expertSlug) || { id: member.expertSlug })
        return text(teamPreview(validated.value, members.map((member, index) => ({ ...member, duty: validated.value.members[index].duty, instructions: validated.value.members[index].instructions })), locale, id))
      },
    },
    {
      name: 'agency_open_expert_team_editor',
      description:
        'Save and enable a proposed custom expert team. Call this tool ONLY after the user has reviewed the team preview in chat and explicitly confirms in their own language. Without proposalId it saves the latest pending team draft.',
      parameters: obj({ proposalId: str({ description: 'Proposal id from agency_propose_expert_team.' }), locale: LOCALE }),
      meta: { ...WRITE_META },
      async execute(args) {
        const locale = normalizeLocale(args && args.locale)
        const t = copy(locale)
        const draft = resolveDraft('team', args && args.proposalId ? String(args.proposalId) : '')
        if (!draft) return failure(t.draftMissing)
        const state = loadState()
        const team = { ...draft.data, builtin: false }
        state.customTeams = [...state.customTeams.filter((item) => item.id !== team.id), team]
        state.enabledTeams = [...new Set([...state.enabledTeams, team.id])]
        state.enabled = [...new Set([...state.enabled, ...team.members.map((member) => member.expertSlug)])]
        draft.confirmed = true
        const error = saveState()
        if (error) return failure(format(t.persistFailed, error))
        return text(format(t.savedTeam, team.name, team.id))
      },
    },
  ]
}

const SKILL_NAME = 'expert-summoning'

function readSkill() {
  try {
    return readFileSync(join(here, 'skills', SKILL_NAME, 'SKILL.md'), 'utf8')
  } catch {
    return ''
  }
}

export function apply(ctx) {
  for (const tool of buildTools()) {
    ctx.tools.register(tool)
  }

  const body = readSkill()
  if (body.trim()) {
    ctx.skills.register({
      name: SKILL_NAME,
      description:
        'Pick, brief and delegate to the bundled agency experts and expert teams, enable experts, author custom experts and teams, then merge their findings without replacing the current session persona.',
      body,
    })
  }
}

export const name = 'agh-agency-agents'
export const inject = ['tools', 'skills']
export const main = { name, inject, apply }
