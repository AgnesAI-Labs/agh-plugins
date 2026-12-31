import assert from 'node:assert/strict'
import test from 'node:test'
import { findEntry, installTargetOf, searchCatalog, tokenize } from '../lib/search.mjs'

const catalog = {
  count: 4,
  categories: {
    notify: { en: 'Notifications', zh: '通知提醒' },
    image: { en: 'Image generation', zh: '图片生成' },
    ui: { en: 'UI enhancements', zh: '界面增强' },
  },
  plugins: [
    {
      name: 'ping-bot',
      owner: 'example-org',
      url: 'https://github.com/example-org/ping-bot',
      category: 'notify',
      description: { en: 'Sends a desktop notification when a long job finishes.', zh: '长任务结束时发送桌面通知。' },
      npm: 'ping-bot',
      version: '1.4.0',
      stars: 120,
      downloads: 900,
      capabilities: ['network'],
      install: 'dsh plugin --profile web add ping-bot',
      added: '2026-01-02',
    },
    {
      name: 'paint-canvas',
      owner: 'example-org',
      url: 'https://github.com/example-org/paint-canvas',
      category: 'image',
      description: { en: 'Image generation from a prompt, with a local canvas preview.', zh: '根据提示词生成图片，带本地画布预览。' },
      npm: null,
      version: null,
      stars: 45,
      downloads: null,
      capabilities: ['network', 'fs-write'],
      install: 'dsh plugin --profile web add example-org/paint-canvas',
      added: '2026-02-01',
    },
    {
      name: 'theme-tweak',
      owner: 'other-org',
      url: 'https://github.com/other-org/theme-tweak',
      category: 'ui',
      description: { en: 'Theme presets for the chat surface.', zh: '聊天界面的主题预设。' },
      npm: 'theme-tweak',
      version: '0.9.0',
      stars: 12,
      downloads: 250,
      capabilities: ['fs-read'],
      install: 'dsh plugin --profile web add theme-tweak',
      added: '2025-12-11',
    },
    {
      name: 'notify-hub',
      owner: 'third-org',
      url: 'https://github.com/third-org/notify-hub',
      category: 'notify',
      description: { en: 'Routes alerts to Feishu and WeCom channels.', zh: '把提醒路由到飞书与企业微信。' },
      npm: 'notify-hub',
      version: '2.0.0',
      stars: 88,
      downloads: 2000,
      capabilities: ['network', 'shell'],
      install: 'dsh plugin --profile web add notify-hub',
      added: '2026-03-04',
    },
  ],
}

test('tokenizer drops filler and keeps meaningful pieces', () => {
  const terms = tokenize('帮我找找 通知 插件')
  assert.ok(terms.includes('通知'))
  assert.ok(!terms.includes('插件'))
  assert.ok(!terms.includes('帮我找找'))
})

test('a synonym finds the entry that words it another way', () => {
  const result = searchCatalog(catalog, { query: '通知提醒', limit: 5 })
  const names = result.hits.map((hit) => hit.entry.name)
  assert.ok(names.includes('ping-bot'))
  assert.ok(names.includes('notify-hub'))
})

test('name hits outrank description hits', () => {
  const result = searchCatalog(catalog, { query: 'theme', limit: 5 })
  assert.equal(result.hits[0].entry.name, 'theme-tweak')
})

test('category and capability filters narrow the set', () => {
  const notify = searchCatalog(catalog, { query: '', category: 'notify', sort: 'downloads', limit: 5 })
  assert.deepEqual(notify.hits.map((hit) => hit.entry.name), ['notify-hub', 'ping-bot'])
  const writable = searchCatalog(catalog, { query: '', capability: 'fs-write', sort: 'downloads', limit: 5 })
  assert.deepEqual(writable.hits.map((hit) => hit.entry.name), ['paint-canvas'])
})

test('empty query sorts by downloads', () => {
  const result = searchCatalog(catalog, { query: '', sort: 'downloads', limit: 3 })
  assert.equal(result.hits[0].entry.name, 'notify-hub')
})

test('entries are found by name, npm name and repository', () => {
  assert.equal(findEntry(catalog, 'paint-canvas').name, 'paint-canvas')
  assert.equal(findEntry(catalog, 'theme-tweak').name, 'theme-tweak')
  assert.equal(findEntry(catalog, 'https://github.com/third-org/notify-hub').name, 'notify-hub')
  assert.equal(findEntry(catalog, 'missing-entry'), null)
})

test('install targets come from the entry, not from a guess', () => {
  assert.equal(installTargetOf(catalog.plugins[0]), 'ping-bot')
  assert.equal(installTargetOf(catalog.plugins[1]), 'example-org/paint-canvas')
})
