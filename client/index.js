// First-run notice page for the AGH workbench (browser half).
//
// The desktop notice was a blocking dialog rendered by the client plugin. AGH
// community plugins contribute a profile page instead, so the same copy — the
// internal-testing declaration, the product introduction and the two public
// links — is rendered here, and the acknowledgement itself stays in the
// onboarding_status / onboarding_acknowledge tools.
import React from 'react'

const h = React.createElement

const copy = {
  en: {
    title: 'Internal Testing Notice',
    pageTitle: 'First-run notice',
    declaration:
      'The 0.1 release is still in a testing stage for plugin developers. Many areas need further improvement, and we welcome feedback from the developer community. The core plugins and foundational APIs will keep evolving rapidly in the coming months.\n\nWe look forward to exploring the limits of intelligence with developers around the world, building on open-source, open, reusable and composable infrastructure. Developers everywhere are welcome to join the plugin ecosystem.',
    aboutTitle: 'About AGH',
    about:
      'AGH provides a local-first, cross-platform agent workbench whose plugins can be added and removed on demand.',
    links: [
      { label: 'Project repository', href: 'https://github.com/dataelement/dsh-desktop' },
      { label: 'Official site', href: 'https://dshdesktop.com/zh/' },
    ],
    acceptTitle: 'Recording your acknowledgement',
    accept:
      'This notice is shown once per profile. Ask the assistant to run onboarding_acknowledge after you accept it; onboarding_status reports whether this profile has already accepted. The record lives in the plugin store, so it survives upgrades and is never copied from another installation.',
  },
  'zh-CN': {
    title: '内测声明',
    pageTitle: '首启须知',
    declaration:
      '目前的 0.1 版本仍处在面向插件开发者进行测试的阶段，还有许多地方需要持续改进和打磨，希望听取广大开发者的反馈建议。预计核心插件以及基础 API 都会在接下来的一段时间内快速迭代、持续演化。\n\n我们期待与全球开发者一起，在开源、开放、可复用、可组合的基础设施之上，共同探索智能上限。欢迎全球开发者加入插件生态。',
    aboutTitle: '关于 AGH',
    about: 'AGH 提供本地优先、跨平台的智能体工作台体验，插件可以按需增删。',
    links: [
      { label: '项目仓库', href: 'https://github.com/dataelement/dsh-desktop' },
      { label: '项目官网', href: 'https://dshdesktop.com/zh/' },
    ],
    acceptTitle: '记录你的确认',
    accept:
      '本须知每个配置文件只展示一次。确认后请让助手运行 onboarding_acknowledge；onboarding_status 会报告该配置文件是否已经确认。确认记录保存在插件存储中，升级不会重复提示，也不会沿用其他安装的确认。',
  },
}

export function apply(ctx, config) {
  const publicConfig = config?.publicConfig ?? {}

  function NoticePage() {
    const locale = React.useSyncExternalStore(ctx.locale.subscribe, () => ctx.locale.locale)
    const t = copy[locale] ?? copy.en
    const paragraphs = t.declaration.split('\n\n')

    React.useEffect(() => {
      document.title = `${t.pageTitle} · ${publicConfig.productName ?? 'AGH'}`
    }, [t.pageTitle])

    return h(
      'section',
      { 'aria-label': t.title, 'data-agh-onboarding': 'notice' },
      h(
        'header',
        null,
        h('p', { 'data-agh-onboarding': 'brand' }, publicConfig.productName ?? 'AGH'),
        h('h1', null, t.title),
      ),
      h(
        'div',
        { 'data-agh-onboarding': 'declaration' },
        paragraphs.map((paragraph, index) => h('p', { key: `p${index}` }, paragraph)),
      ),
      h('h2', null, t.aboutTitle),
      h('p', null, t.about),
      h(
        'ul',
        { 'data-agh-onboarding': 'links' },
        t.links.map((link) =>
          h(
            'li',
            { key: link.href },
            h('a', { href: link.href, target: '_blank', rel: 'noreferrer' }, link.label),
          ),
        ),
      ),
      h('h2', null, t.acceptTitle),
      h('p', null, t.accept),
      h(
        'p',
        { 'data-agh-onboarding': 'tools' },
        h('code', null, 'onboarding_status'),
        ' · ',
        h('code', null, 'onboarding_acknowledge'),
      ),
    )
  }

  ctx.homeEntries.register({
    id: 'desktop-onboarding',
    icon: 'info',
    titleKey: 'desktop-onboarding',
    order: 80,
    placement: 'secondary',
    component: NoticePage,
  })
}
