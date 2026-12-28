// AGH community plugin — first-run onboarding notice (host half).
//
// Upstream is a desktop first-run notice: a blocking dialog with the
// internal-testing declaration, a project introduction and two public links,
// plus a durable acknowledgement so a release never re-prompts an installation
// the user already accepted.
//
// AGH community plugins cannot own the host's boot dialog or its HTTP routes,
// so the notice is mapped onto two surfaces that AGH does expose:
//   - tools   onboarding_status (read-only) reports whether the notice should
//             still be shown for this profile, and onboarding_acknowledge
//             (write) records the acknowledgement in the plugin's own store.
//   - client  client/agnes.client.json mounts a "首启须知" profile page that
//             renders the same declaration, introduction and links.
//
// The acknowledgement lives in the plugin-owned store (capabilities.store), so
// it survives upgrades and re-prompts only a profile that has never accepted.
// The upstream install marker (written by the desktop host before the plugin
// loads) has no AGH equivalent; see README.md.

const Kind = Symbol.for('TypeBox.Kind')

const str = (options = {}) => ({ [Kind]: 'String', type: 'string', ...options })
const bool = (options = {}) => ({ [Kind]: 'Boolean', type: 'boolean', ...options })
const obj = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const ACK_KEY = 'acknowledgement'
const VERSION = '0.1.0'

export const NOTICE = {
  productName: 'AGH',
  title: '内测声明',
  titleEn: 'Internal Testing Notice',
  declaration:
    '目前的 0.1 版本仍处在面向插件开发者进行测试的阶段，还有许多地方需要持续改进和打磨，希望听取广大开发者的反馈建议。预计核心插件以及基础 API 都会在接下来的一段时间内快速迭代、持续演化。\n\n我们期待与全球开发者一起，在开源、开放、可复用、可组合的基础设施之上，共同探索智能上限。欢迎全球开发者加入插件生态。',
  declarationEn:
    'The 0.1 release is still in a testing stage for plugin developers. Many areas need further improvement, and we welcome feedback from the developer community. The core plugins and foundational APIs will keep evolving rapidly in the coming months.\n\nWe look forward to exploring the limits of intelligence with developers around the world, building on open-source, open, reusable and composable infrastructure. Developers everywhere are welcome to join the plugin ecosystem.',
  about:
    'AGH 提供本地优先、跨平台的智能体工作台体验，插件可以按需增删。',
  aboutEn:
    'AGH provides a local-first, cross-platform agent workbench whose plugins can be added and removed on demand.',
  links: [
    { label: '项目仓库', labelEn: 'Project repository', href: 'https://github.com/dataelement/dsh-desktop' },
    { label: '项目官网', labelEn: 'Official site', href: 'https://dshdesktop.com/zh/' },
  ],
}

const text = (value) => ({ content: [{ type: 'text', text: String(value) }] })
const failure = (value) => ({ content: [{ type: 'text', text: String(value) }], isError: true })

function storeOf(ctx) {
  const store = ctx?.store
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function') {
    throw new Error('plugin store is unavailable in this profile')
  }
  return store
}

function readAcknowledgement(store) {
  const value = store.get(ACK_KEY)
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  if (value.schemaVersion !== 1 || value.acknowledged !== true) return null
  if (typeof value.acknowledgedAt !== 'string' || !Number.isFinite(Date.parse(value.acknowledgedAt))) return null
  return value
}

function decide(store) {
  const ack = readAcknowledgement(store)
  return {
    eligible: ack === null,
    acknowledged: ack !== null,
    acknowledgedAt: ack?.acknowledgedAt ?? null,
    noticeVersion: ack?.noticeVersion ?? null,
  }
}

const onboardingStatus = {
  name: 'onboarding_status',
  description:
    'Read the first-run notice state for this AGH profile: whether the onboarding notice should still be shown, whether it was acknowledged, and when. Read-only; it never writes state.',
  parameters: obj({}),
  meta: {
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: false,
    replay: 'safe',
  },
  async execute(_args, ctx) {
    try {
      const state = decide(storeOf(ctx))
      return text(
        JSON.stringify(
          {
            ...state,
            productName: NOTICE.productName,
            noticeVersion: VERSION,
            title: NOTICE.title,
            titleEn: NOTICE.titleEn,
            nextAction: state.eligible
              ? 'Call onboarding_acknowledge after the user accepts the notice.'
              : 'Nothing to do: this profile already accepted the notice.',
          },
          null,
          2,
        ),
      )
    } catch (error) {
      return failure(`Could not read onboarding state: ${error instanceof Error ? error.message : String(error)}`)
    }
  },
}

const onboardingAcknowledge = {
  name: 'onboarding_acknowledge',
  description:
    'Record that the user accepted the first-run notice for this AGH profile. Idempotent: an already acknowledged profile returns its original timestamp instead of writing again.',
  parameters: obj({
    noticeVersion: str({
      description: `Notice version being accepted; defaults to ${VERSION}.`,
    }),
  }),
  meta: {
    isReadOnly: false,
    isDestructive: false,
    isConcurrencySafe: false,
    isOpenWorld: false,
    replay: 'idempotent',
  },
  async execute(args, ctx) {
    try {
      const store = storeOf(ctx)
      const existing = readAcknowledgement(store)
      if (existing) {
        return text(
          JSON.stringify(
            { acknowledged: true, acknowledgedAt: existing.acknowledgedAt, noticeVersion: existing.noticeVersion, written: false },
            null,
            2,
          ),
        )
      }
      const acknowledgedAt = new Date().toISOString()
      const record = {
        schemaVersion: 1,
        acknowledged: true,
        acknowledgedAt,
        noticeVersion: typeof args?.noticeVersion === 'string' && args.noticeVersion.trim() ? args.noticeVersion.trim() : VERSION,
      }
      store.transaction(() => {
        if (readAcknowledgement(store)) return
        store.set(ACK_KEY, record)
      })
      return text(
        JSON.stringify(
          { acknowledged: true, acknowledgedAt: record.acknowledgedAt, noticeVersion: record.noticeVersion, written: true },
          null,
          2,
        ),
      )
    } catch (error) {
      return failure(`Could not save onboarding acknowledgement: ${error instanceof Error ? error.message : String(error)}`)
    }
  },
}

export const main = {
  inject: ['tools'],
  apply(ctx) {
    ctx.tools.register(onboardingStatus)
    ctx.tools.register(onboardingAcknowledge)
  },
}
