// Every tool schema below is a TypeBox.Kind-tagged object tree built by ./schema.mjs
// (Kind / Optional symbols only, no runtime dependency), so the harness can
// interpret the parameters at registration time.
import { boolean, enumeration, integer, object, optional, string } from './schema.mjs'
import { DEFAULT_COOLDOWN_MS, DISTRIBUTIONS, mergeDiscovered, readPool, vanishedAccounts, writePool } from './store.mjs'
import {
  failoverOrder,
  nextAccount,
  regionOf,
  resolveAccounts,
  setCooldown,
} from './selection.mjs'
import { claimDailyCheckin, fetchCheckinStatus, failureText } from './upstream.mjs'
import { addKey, readAggregate, redactKey, removeKey, vendorRows, writeAggregate } from './aggregate.mjs'
import { createChannelTools } from './channels.mjs'
import { aggregateVendor } from './catalogs.mjs'
import { recordClaim, readLedger } from './ledger.mjs'
import { DEFAULT_GATEWAY_PORT, gatewayStatus, startGateway, stopGateway } from './gateway.mjs'

const readOnlyMeta = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
  replay: 'safe',
  requiresApproval: 'never',
  deferLoading: true,
  discoveryGroup: 'XD Pool',
}

const networkReadOnlyMeta = { ...readOnlyMeta, isOpenWorld: true }

const localWriteMeta = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  isOpenWorld: false,
  replay: 'never',
  requiresApproval: 'always',
  discoveryGroup: 'XD Pool',
}

const networkWriteMeta = { ...localWriteMeta, isOpenWorld: true }

const ok = (text) => ({ content: [{ type: 'text', text }] })
const bad = (text) => ({ content: [{ type: 'text', text }], isError: true })

function nowIso() {
  return new Date().toISOString()
}

function formatWhen(ms) {
  if (!ms || ms <= 0) return '未知'
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return '未知'
  return `${date.toISOString().slice(0, 16).replace('T', ' ')}Z`
}

function formatRemaining(ms) {
  if (ms <= 0) return '已结束'
  const total = Math.ceil(ms / 1000)
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return minutes > 0 ? `${minutes} 分 ${seconds} 秒` : `${seconds} 秒`
}

function statusReport(resolved) {
  const cooling = resolved.rows.filter((row) => row.cooling)
  const expired = resolved.rows.filter((row) => row.tokenExpired)
  const next = nextAccount(resolved)
  const order = failoverOrder(resolved)
  const lines = []
  lines.push(`XD Pool · ${resolved.rows.length} 个账号（${resolved.rows.length - cooling.length} 可用 / ${cooling.length} 冷却中）`)
  lines.push(`分配方式：${resolved.settings.distribution}（可选 ${DISTRIBUTIONS.join(' / ')}）· 冷却时长 ${Math.round(resolved.settings.cooldownMs / 1000)} 秒`)
  lines.push(`下一个账号：${next ? `${next.label}（${next.region === 'global' ? '国际版' : '国内版'}）` : '无可用账号'}`)
  if (order.length > 1) lines.push(`故障切换顺序：${order.map((row) => row.label).join(' → ')}`)
  if (expired.length > 0) lines.push(`令牌已过期：${expired.map((row) => row.label).join('、')}`)
  if (resolved.vanished.length > 0) lines.push(`池中已离线的历史账号：${resolved.vanished.length} 个（xdpool_sync_pool 可清理）`)
  if (resolved.store.damaged) lines.push(`注意：状态文件损坏，已按空池处理（${resolved.store.path}）`)
  lines.push(`状态文件：${resolved.store.path}${resolved.store.present ? '' : '（尚未创建）'}`)
  return lines.join('\n')
}

function accountLines(resolved) {
  const now = Date.now()
  return resolved.rows.map((row, index) => {
    const flags = []
    if (row.live) flags.push('当前登录')
    if (row.cooling) flags.push(`冷却中 · 剩余 ${formatRemaining(row.cooldownUntilMs - now)}`)
    if (row.tokenExpired) flags.push('令牌过期')
    const tokenLine = row.credential.expiresAtMs > 0 ? `令牌到期 ${formatWhen(row.credential.expiresAtMs)}` : '令牌无到期时间'
    return `${index + 1}. ${row.label} · ${row.region === 'global' ? '国际版' : '国内版'} · ${row.domain} · ${tokenLine}${flags.length > 0 ? ` · ${flags.join(' / ')}` : ''}`
  })
}

function targetRows(resolved, account) {
  if (account === undefined) return resolved.rows
  const needle = String(account).trim()
  if (needle === '') return []
  return resolved.rows.filter(
    (row) => row.id === needle || row.label === needle || row.label.startsWith(needle) || row.domain === needle,
  )
}

function unknownAccount(account, resolved) {
  const labels = resolved.rows.map((row) => row.label)
  return bad(
    `找不到账号「${account}」。可用的账号：${labels.length > 0 ? labels.join('、') : '（本机还没有发现任何 WorkBuddy 账号）'}`,
  )
}

function createStatusTool() {
  return {
    name: 'xdpool_status',
    description:
      'Report XD Pool health from local state only (no network): how many WorkBuddy accounts were discovered, how many are cooling down, the failover order and which account serves next.',
    parameters: object({}),
    meta: readOnlyMeta,
    async execute() {
      try {
        const resolved = resolveAccounts()
        return ok(statusReport(resolved))
      } catch (error) {
        return bad(`读取账号池状态失败：${failureText(error)}`)
      }
    },
  }
}

function createAccountsTool() {
  return {
    name: 'xdpool_accounts',
    description:
      'List every WorkBuddy account signed in on this machine with its label, region, token expiry and cooldown. Reads local credential files only; tokens are never printed.',
    parameters: object({}),
    meta: readOnlyMeta,
    async execute() {
      try {
        const resolved = resolveAccounts()
        if (resolved.rows.length === 0) {
          return ok(
            '本机还没有发现 WorkBuddy 账号。\n' +
              '在 WorkBuddy 桌面 App 里登录一次，然后重新运行本工具：登录时写入的凭据会被自动发现，换过几个号就有几个号。\n' +
              `已扫描目录：${resolved.discovery.dirs.map((scan) => `${scan.dir}${scan.present ? '' : '（不存在）'}`).join('；')}`,
          )
        }
        const header = `${resolved.rows.length} 个账号：`
        return ok(`${header}\n${accountLines(resolved).join('\n')}`)
      } catch (error) {
        return bad(`列出账号失败：${failureText(error)}`)
      }
    },
  }
}

function createDoctorTool() {
  return {
    name: 'xdpool_doctor',
    description:
      'Diagnose local account discovery without touching the network: which credential directories exist, which files could not be read (encrypted, malformed, expired refresh), and whether the pool state file is damaged.',
    parameters: object({}),
    meta: readOnlyMeta,
    async execute() {
      try {
        const resolved = resolveAccounts()
        const lines = ['XD Pool 诊断（仅本机，不联网）']
        for (const scan of resolved.discovery.dirs) {
          lines.push(`· 目录 ${scan.dir}：${scan.present ? `存在，${scan.files.length} 个可用凭据` : '不存在'}`)
        }
        for (const skipped of resolved.discovery.skipped) {
          const reasonText = {
            encrypted_credential: '字段被桌面 App 加密，需要桌面 App 在本机且已登录才能读取',
            no_access_token: '没有访问令牌（可能只是占位文件）',
            refresh_expired: '刷新令牌已过期，需要回桌面 App 重新登录',
            malformed_json: '不是合法 JSON（可能正在写入）',
            unexpected_document: '文档结构无法识别',
            unreadable_file: '文件不可读',
          }[skipped.reason] || skipped.reason
          lines.push(`· 跳过 ${skipped.path}：${reasonText}`)
        }
        if (resolved.store.damaged) lines.push(`· 状态文件损坏，已按空池处理：${resolved.store.path}`)
        else if (!resolved.store.present) lines.push(`· 状态文件尚未创建：${resolved.store.path}`)
        else lines.push(`· 状态文件正常：${resolved.store.path}（${Object.keys(resolved.store.pool.accounts).length} 条历史账号）`)
        const missing = resolved.rows.filter((row) => !row.saved)
        if (missing.length > 0) {
          lines.push(`· 有 ${missing.length} 个账号还没写进池：运行 xdpool_sync_pool 持久保存（冷却与顺序才会跨重启保留）`)
        }
        lines.push(resolved.rows.length > 0 ? `· 结论：可用账号 ${resolved.rows.length} 个` : '· 结论：没有可用账号，先在桌面 App 登录一次')
        return ok(lines.join('\n'))
      } catch (error) {
        return bad(`诊断失败：${failureText(error)}`)
      }
    },
  }
}

function createSyncTool() {
  return {
    name: 'xdpool_sync_pool',
    description:
      'Persist every discovered WorkBuddy account into the pool state file so cooldown and failover order survive restarts. Optionally prune accounts that are no longer signed in on this machine.',
    parameters: object({ prune: optional(boolean()) }),
    meta: localWriteMeta,
    async execute(args) {
      try {
        const resolved = resolveAccounts()
        if (resolved.rows.length === 0) {
          return bad('没有发现任何 WorkBuddy 账号，先在本机桌面 App 登录一次再同步。')
        }
        const merged = mergeDiscovered(resolved.store.pool, resolved.discovery.accounts)
        const pruned = []
        if (args.prune === true) {
          for (const row of vanishedAccounts(resolved.store.pool, resolved.discovery.accounts)) {
            pruned.push(row.label || row.id)
            delete merged.accounts[row.id]
          }
        }
        const target = writePool({ schemaVersion: 1, settings: resolved.store.pool.settings, accounts: merged.accounts })
        const parts = [`已同步 ${Object.keys(merged.accounts).length} 个账号到 ${target}`]
        if (pruned.length > 0) parts.push(`清理离线账号：${pruned.join('、')}`)
        return ok(parts.join('\n'))
      } catch (error) {
        return bad(`同步账号池失败：${failureText(error)}`)
      }
    },
  }
}

function createResetTool() {
  return {
    name: 'xdpool_reset_cooldowns',
    description:
      'Clear the 429 cooldown of one account (by label or id) or of the whole pool, so every account enters the failover order again immediately.',
    parameters: object({ account: optional(string(64, 1)) }),
    meta: localWriteMeta,
    async execute(args) {
      try {
        const resolved = resolveAccounts()
        if (resolved.rows.length === 0) return bad('账号池是空的，没有冷却可以清除。')
        if (args.account !== undefined) {
          const targets = targetRows(resolved, args.account)
          if (targets.length === 0) return unknownAccount(args.account, resolved)
          for (const row of targets) setCooldown(resolved, row.id, null)
          return ok(`已清除冷却：${targets.map((row) => row.label).join('、')}`)
        }
        for (const row of resolved.rows) setCooldown(resolved, row.id, null)
        return ok(`已清除全部冷却：${resolved.rows.map((row) => row.label).join('、')}`)
      } catch (error) {
        return bad(`清除冷却失败：${failureText(error)}`)
      }
    },
  }
}

function createCheckinStatusTool() {
  return {
    name: 'xdpool_checkin_status',
    description:
      "Ask the WorkBuddy billing gateway for today's check-in state of one account or every account: whether the activity is open, whether today is claimed, streak days and the daily credit. Read-only; nothing is claimed.",
    parameters: object({ account: optional(string(64, 1)) }),
    meta: networkReadOnlyMeta,
    async execute(args) {
      try {
        const resolved = resolveAccounts()
        if (resolved.rows.length === 0) {
          return bad('没有发现任何 WorkBuddy 账号，无法查询签到状态。先在本机桌面 App 登录一次。')
        }
        const targets = args.account === undefined ? resolved.rows : targetRows(resolved, args.account)
        if (targets.length === 0) return unknownAccount(args.account, resolved)
        const results = await Promise.allSettled(
          targets.map(async (row) => {
            const status = await fetchCheckinStatus(row.credential)
            return { row, status }
          }),
        )
        const lines = [`签到状态（${targets.length} 个账号）：`]
        let failures = 0
        results.forEach((result, index) => {
          const row = targets[index]
          if (result.status === 'rejected') {
            failures += 1
            lines.push(`· ${row.label}：查询失败 — ${failureText(result.reason)}`)
            return
          }
          const status = result.value.status
          if (!status.active) {
            lines.push(`· ${row.label}：当前无签到活动（不是故障）`)
            return
          }
          lines.push(
            `· ${row.label}：${status.todayCheckedIn ? '今日已签到' : '今日未签到'} · 连登 ${status.streakDays} 天 · 每日 ${status.dailyCredit} 积分` +
              (status.isStreakDay ? ` · 连登日（第 ${status.nextStreakDay} 天档）` : ''),
          )
        })
        return failures === results.length ? bad(lines.join('\n')) : ok(lines.join('\n'))
      } catch (error) {
        return bad(`查询签到状态失败：${failureText(error)}`)
      }
    },
  }
}

function createCheckinTool() {
  return {
    name: 'xdpool_checkin',
    description:
      "Claim today's check-in reward for one account or for every account in the pool. Already-claimed and inactive-activity answers are reported as normal results, not failures.",
    parameters: object({ account: optional(string(64, 1)) }),
    meta: networkWriteMeta,
    async execute(args) {
      try {
        const resolved = resolveAccounts()
        if (resolved.rows.length === 0) return bad('没有发现任何 WorkBuddy 账号，无法签到。')
        const targets = args.account === undefined ? resolved.rows : targetRows(resolved, args.account)
        if (targets.length === 0) return unknownAccount(args.account, resolved)
        const results = await Promise.allSettled(targets.map((row) => claimDailyCheckin(row.credential)))
        const lines = [`签到结果（${targets.length} 个账号）：`]
        let total = 0
        results.forEach((result, index) => {
          const row = targets[index]
          if (result.status === 'rejected') {
            const reason = result.reason
            if (reason && reason.unavailable) {
              lines.push(`· ${row.label}：当前无签到活动（不是故障）`)
              return
            }
            lines.push(`· ${row.label}：失败 — ${failureText(reason)}`)
            return
          }
          const claim = result.value
          total += claim.credit
          if (claim.already) lines.push(`· ${row.label}：今日已签到（不重复领取）`)
          else if (claim.unavailable) lines.push(`· ${row.label}：当前无签到活动（不是故障）`)
          else {
            recordClaim(row.label, claim.credit, claim.streakDays)
            lines.push(`· ${row.label}：领到 ${claim.credit} 积分 · 连登 ${claim.streakDays} 天`)
          }
        })
        lines.push(`本轮合计 ${total} 积分`)
        const failed = results.filter((result) => result.status === 'rejected' && !(result.reason && result.reason.unavailable))
        return failed.length === results.length ? bad(lines.join('\n')) : ok(lines.join('\n'))
      } catch (error) {
        return bad(`签到失败：${failureText(error)}`)
      }
    },
  }
}

function createSettingsTool() {
  return {
    name: 'xdpool_settings',
    description:
      'Read or change the pool distribution mode (priority, round-robin, balanced, sticky) and the 429 cooldown length. With no arguments it reports the current settings; passing either field persists it.',
    parameters: object({
      distribution: optional(enumeration(...DISTRIBUTIONS)),
      cooldownSeconds: optional(integer(0, 86400)),
    }),
    meta: localWriteMeta,
    async execute(args) {
      try {
        const store = readPool()
        const pool = store.pool
        const changes = []
        if (args.distribution !== undefined && args.distribution !== pool.settings.distribution) {
          pool.settings.distribution = args.distribution
          if (args.distribution !== 'round-robin') delete pool.settings.cursor
          if (args.distribution !== 'sticky') delete pool.settings.stickyAccountId
          changes.push(`分配方式 → ${args.distribution}`)
        }
        if (args.cooldownSeconds !== undefined && args.cooldownSeconds * 1000 !== pool.settings.cooldownMs) {
          pool.settings.cooldownMs = args.cooldownSeconds * 1000
          changes.push(`冷却时长 → ${args.cooldownSeconds} 秒`)
        }
        if (changes.length > 0) writePool(pool)
        const resolved = resolveAccounts()
        const order = failoverOrder(resolved).map((row) => row.label)
        const lines = [
          `${changes.length > 0 ? '已更新' : '当前设置'}：分配方式 ${pool.settings.distribution} · 冷却 ${Math.round(pool.settings.cooldownMs / 1000)} 秒`,
          `可选分配方式：priority（按发现顺序）· round-robin（轮询）· balanced（最久未用优先）· sticky（固定账号直到冷却）`,
          `下一个账号：${order.length > 0 ? order[0] : '无可用账号'}`,
        ]
        if (changes.length > 0) lines.push(`变更：${changes.join('；')}`)
        return ok(lines.join('\n'))
      } catch (error) {
        return bad(`读写账号池设置失败：${failureText(error)}`)
      }
    },
  }
}

function createAggregateVendorsTool() {
  return {
    name: 'xdpool_aggregate_vendors',
    description:
      'List the 77 external vendors the aggregate lane can carry, with their base URL, model count and how many keys are stored locally. Read-only; keys are not printed.',
    parameters: object({}),
    meta: readOnlyMeta,
    async execute() {
      try {
        const rows = vendorRows(readAggregate().store)
        const keyed = rows.filter((row) => row.keys > 0)
        const lines = [
          `聚合厂商 ${rows.length} 个，其中 ${keyed.length} 个已存 key：`,
          ...rows.map((row) => `· ${row.id} — ${row.name} · ${row.category} · ${row.models} 个模型${row.keys > 0 ? ` · ${row.keys} 个 key` : ''}`),
        ]
        return ok(lines.join('\n'))
      } catch (error) {
        return bad(`读取聚合厂商失败：${failureText(error)}`)
      }
    },
  }
}

function createAggregateKeysTool() {
  return {
    name: 'xdpool_aggregate_keys',
    description:
      'Show which aggregate vendors have keys stored on this machine, masking every key to its last four characters. Read-only.',
    parameters: object({}),
    meta: readOnlyMeta,
    async execute() {
      try {
        const store = readAggregate()
        const entries = Object.entries(store.store.providers)
        if (entries.length === 0) {
          return ok(`还没有存任何聚合 key（${store.path}）。用 xdpool_aggregate_add 添加。`)
        }
        const lines = [`聚合 key（${store.path}）：`]
        for (const [id, entry] of entries) {
          const vendor = aggregateVendor(id)
          lines.push(`· ${id}${vendor ? `（${vendor.name}）` : ''}：${entry.keys.map(redactKey).join('、')}`)
        }
        return ok(lines.join('\n'))
      } catch (error) {
        return bad(`读取聚合 key 失败：${failureText(error)}`)
      }
    },
  }
}

function createAggregateAddTool() {
  return {
    name: 'xdpool_aggregate_add',
    description:
      'Store one external vendor API key in the local aggregate pool (owner-only file). The key is never echoed; on failure the message carries only its last four characters.',
    parameters: object({ provider: string(64, 1), apiKey: string(4096, 1) }),
    meta: localWriteMeta,
    async execute(args) {
      try {
        const vendor = aggregateVendor(args.provider)
        if (!vendor) {
          return bad(`未知聚合厂商「${args.provider}」。用 xdpool_aggregate_vendors 查看可用 id。`)
        }
        const key = String(args.apiKey).trim()
        if (key === '') return bad('apiKey 不能为空。')
        const read = readAggregate()
        addKey(read.store, vendor.id, key)
        const path = writeAggregate(read.store)
        return ok(`已存入 ${vendor.name}（${vendor.id}）的 key ${redactKey(key)}，共 ${read.store.providers[vendor.id].keys.length} 个。文件：${path}`)
      } catch (error) {
        return bad(`保存聚合 key 失败：${failureText(error)}`)
      }
    },
  }
}

function createAggregateRemoveTool() {
  return {
    name: 'xdpool_aggregate_remove',
    description:
      'Remove one stored key (1-based index, default 1) of an aggregate vendor, or every key of that vendor when all=true.',
    parameters: object({ provider: string(64, 1), index: optional(integer(1, 50)), all: optional(boolean()) }),
    meta: localWriteMeta,
    async execute(args) {
      try {
        const read = readAggregate()
        const vendor = aggregateVendor(args.provider)
        const id = vendor ? vendor.id : String(args.provider).trim().toLowerCase()
        if (!read.store.providers[id]) return bad(`本地没有 ${id} 的 key。`)
        if (args.all === true) {
          const count = read.store.providers[id].keys.length
          delete read.store.providers[id]
          const path = writeAggregate(read.store)
          return ok(`已删除 ${id} 的全部 ${count} 个 key。文件：${path}`)
        }
        const removed = removeKey(read.store, id, args.index ?? 1)
        if (!removed) return bad(`${id} 没有第 ${args.index ?? 1} 个 key。`)
        const path = writeAggregate(read.store)
        return ok(`已删除 ${id} 的第 ${args.index ?? 1} 个 key。文件：${path}`)
      } catch (error) {
        return bad(`删除聚合 key 失败：${failureText(error)}`)
      }
    },
  }
}

function createUsageTool() {
  return {
    name: 'xdpool_usage',
    description:
      'Report the local usage ledger: requests served by the pool and gateway, per-account and per-model counts, and credits claimed by check-in. Read-only, no network.',
    parameters: object({ lines: optional(integer(1, 100)) }),
    meta: readOnlyMeta,
    async execute(args) {
      try {
        const ledger = readLedger({ limit: args.lines ?? 20 })
        if (!ledger.present) return ok('还没有用量记录。账号池服务过请求或签到成功后会写入 ~/.xdpool/ledger.jsonl。')
        const lines = [`已服务 ${ledger.served} 次请求 · 签到累计 ${ledger.claimed} 积分`]
        const accounts = Object.entries(ledger.byAccount).sort((a, b) => b[1] - a[1])
        for (const [account, count] of accounts.slice(0, 10)) lines.push(`· ${account}：${count} 次`)
        const models = Object.entries(ledger.byModel).sort((a, b) => b[1] - a[1])
        for (const [model, count] of models.slice(0, 10)) lines.push(`· 模型 ${model}：${count} 次`)
        const recent = ledger.entries.slice(-10)
        if (recent.length > 0) {
          lines.push('最近记录：')
          for (const entry of recent) {
            lines.push(`· ${entry.at} ${entry.kind === 'claim' ? `签到 +${entry.credit}` : `${entry.model} via ${entry.account}`}`)
          }
        }
        return ok(lines.join('\n'))
      } catch (error) {
        return bad(`读取用量失败：${failureText(error)}`)
      }
    },
  }
}

function createGatewayTool() {
  return {
    name: 'xdpool_gateway',
    description:
      'Start, stop or inspect the local OpenAI-compatible gateway on 127.0.0.1 (default port 8791). /v1/models lists pool and keyed aggregate models; /v1/chat/completions serves pool models and <vendor>/<model> aggregate routes.',
    parameters: object({
      action: enumeration('start', 'stop', 'status'),
      port: optional(integer(1024, 65535)),
    }),
    meta: {
      isReadOnly: false,
      isDestructive: false,
      isConcurrencySafe: false,
      isOpenWorld: true,
      replay: 'never',
      requiresApproval: 'never',
      discoveryGroup: 'XD Pool',
    },
    async execute(args) {
      try {
        if (args.action === 'start') {
          const status = await startGateway(args.port ?? DEFAULT_GATEWAY_PORT)
          return ok(
            status.already
              ? `网关已经在 ${status.baseUrl} 运行。`
              : `网关已启动：${status.baseUrl}\n模型列表：${status.baseUrl}/models · 对话：${status.baseUrl}/chat/completions`,
          )
        }
        if (args.action === 'stop') {
          const stopped = await stopGateway()
          return ok(stopped.stopped ? '网关已停止。' : '网关没有在运行。')
        }
        const status = gatewayStatus()
        return ok(status.running ? `网关运行中：${status.baseUrl}（启动于 ${new Date(status.startedAt).toISOString()}）` : '网关未运行。用 xdpool_gateway action=start 启动。')
      } catch (error) {
        return bad(`网关操作失败：${failureText(error)}`)
      }
    },
  }
}

/** Register every pool tool on the host's tool surface. */
export function registerTools(ctx) {
  for (const tool of createTools()) ctx.tools.register(tool)
}

export function createTools() {
  return [
    createStatusTool(),
    createAccountsTool(),
    createDoctorTool(),
    createSettingsTool(),
    createSyncTool(),
    createResetTool(),
    createCheckinStatusTool(),
    createCheckinTool(),
    createChannelTools()[0],
    createChannelTools()[1],
    createAggregateVendorsTool(),
    createAggregateKeysTool(),
    createAggregateAddTool(),
    createAggregateRemoveTool(),
    createUsageTool(),
    createGatewayTool(),
  ]
}

export const DEFAULT_SETTINGS = { cooldownMs: DEFAULT_COOLDOWN_MS, distribution: 'priority' }
export { nowIso }
