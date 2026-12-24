import assert from 'node:assert/strict'
import test from 'node:test'

import { main } from '../index.mjs'
import {
  HOOK_SPEECH_CATEGORIES,
  hookSpeechPools,
  inspectHookSpeech,
  pickHookSpeech,
  validateHookSpeech,
} from '../lib/speech.mjs'

test('每条内置文案都通过校验并以大写开头', () => {
  for (const category of HOOK_SPEECH_CATEGORIES) {
    for (const message of hookSpeechPools[category]) {
      assert.match(message, /^[A-Z]/, `${category} 文案必须以大写字母开头：${message}`)
      assert.equal(validateHookSpeech(message), message)
    }
  }
})

test('picker 支持按下标复现与越界夹取', () => {
  assert.equal(pickHookSpeech('thinking', { index: 0 }), 'Thinking it through')
  assert.equal(pickHookSpeech('success', { index: 3 }), 'Nice, finished')
  assert.equal(pickHookSpeech('thinking', { index: -5 }), 'Thinking it through')
  assert.equal(pickHookSpeech('thinking', { index: 99 }), 'Working it out')
  assert.equal(pickHookSpeech('permission', { random: () => 0.99 }), 'Approval needed')
  assert.throws(() => pickHookSpeech('nope'), RangeError)
})

test('校验拒绝多行、代码、URL、路径与密钥', () => {
  const unsafe = ['', 'a'.repeat(141), 'line\nbreak', 'const x = 1', 'https://example.com', '/Users/alvin/project', 'api_key=secret']
  for (const message of unsafe) {
    assert.throws(() => validateHookSpeech(message), `${message} 应被拒绝`)
    assert.equal(inspectHookSpeech(message).ok, false)
  }
  const result = inspectHookSpeech('see https://example.com and run const x = 1')
  assert.equal(result.ok, false)
  assert.ok(result.violations.length >= 2, '应一次列出多条违规')
})

test('插件注册三个工具与一份技能，且结果形状正确', async () => {
  const tools = new Map()
  const skills = []
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
      },
    },
    skills: {
      register(definition) {
        skills.push(definition)
      },
    },
  }
  main.apply(ctx)

  assert.deepEqual([...tools.keys()].sort(), [
    'agent_events_list_speech_pools',
    'agent_events_pick_speech',
    'agent_events_validate_speech',
  ])
  assert.equal(skills.length, 1)
  assert.match(skills[0].name, /^[a-z][a-z0-9-]*$/)
  assert.ok(skills[0].body.length > 100)

  for (const definition of tools.values()) {
    assert.equal(definition.parameters[Symbol.for('TypeBox.Kind')], 'Object')
    for (const key of ['isReadOnly', 'isDestructive', 'isConcurrencySafe', 'isOpenWorld']) {
      assert.equal(typeof definition.meta[key], 'boolean', `${definition.name} 缺 ${key}`)
    }
    assert.ok(!(definition.meta.isReadOnly && definition.meta.isDestructive))
  }

  const picked = await tools.get('agent_events_pick_speech').execute({ category: 'success', index: 1 })
  assert.equal(picked.isError, undefined)
  assert.match(picked.content[0].text, /That worked/)

  const rejected = await tools.get('agent_events_pick_speech').execute({ category: 'unknown' })
  assert.equal(rejected.isError, true)

  const valid = await tools.get('agent_events_validate_speech').execute({ message: 'Approval needed' })
  assert.equal(valid.isError, undefined)

  const invalid = await tools.get('agent_events_validate_speech').execute({ message: 'visit www.example.com' })
  assert.equal(invalid.isError, true)
  assert.match(invalid.content[0].text, /SPEECH_URL/)

  const pools = await tools.get('agent_events_list_speech_pools').execute()
  assert.match(pools.content[0].text, /permission/)
})
