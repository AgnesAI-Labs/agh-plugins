import assert from 'node:assert/strict'
import test from 'node:test'
import { planTarget, splitVersionedNpm, targetFromInstallCommand } from '../lib/targets.mjs'

test('npm name maps to a package add command', () => {
  const plan = planTarget({ target: 'example-plugin' })
  assert.equal(plan.ok, true)
  assert.equal(plan.kind, 'npm')
  assert.equal(plan.command, 'agh package add npm:example-plugin')
  assert.match(plan.notes.join(' '), /No version pinned/u)
})

test('npm version is honoured from the specifier and from the field', () => {
  assert.equal(planTarget({ target: 'example-plugin@1.2.3' }).command, 'agh package add npm:example-plugin@1.2.3')
  assert.equal(planTarget({ target: '@scope/example@2.0.0' }).command, 'agh package add npm:@scope/example@2.0.0')
  assert.equal(planTarget({ target: 'example-plugin', version: '3.1.0' }).command, 'agh package add npm:example-plugin@3.1.0')
})

test('scoped packages survive the version split', () => {
  assert.deepEqual(splitVersionedNpm('@scope/name'), { name: '@scope/name', version: '' })
  assert.deepEqual(splitVersionedNpm('@scope/name@1.0.0'), { name: '@scope/name', version: '1.0.0' })
  assert.deepEqual(splitVersionedNpm('name@1.0.0'), { name: 'name', version: '1.0.0' })
})

test('owner/repo maps to a git URL', () => {
  const plan = planTarget({ target: 'example-org/example-plugin' })
  assert.equal(plan.kind, 'github')
  assert.equal(plan.command, 'agh package add https://github.com/example-org/example-plugin.git')
})

test('a GitHub tree URL keeps the monorepo folder as a note', () => {
  const plan = planTarget({ target: 'https://github.com/example-org/mono/tree/main/packages/widget' })
  assert.equal(plan.kind, 'github')
  assert.equal(plan.command, 'agh package add https://github.com/example-org/mono.git')
  assert.match(plan.notes.join(' '), /packages\/widget/u)
})

test('release archives install through plugins add', () => {
  const plan = planTarget({ target: 'https://github.com/example-org/example-plugin/releases/download/v1.0.0/example-plugin-1.0.0.tgz' })
  assert.equal(plan.kind, 'tarball')
  assert.match(plan.command, /^agh plugins add https:\/\//u)
})

test('local folders install through plugins add', () => {
  for (const target of ['/tmp/plugin', './plugin', '../plugin', '~/plugins/x']) {
    const plan = planTarget({ target })
    assert.equal(plan.kind, 'path', target)
    assert.equal(plan.command, `agh plugins add ${target} --yes`)
  }
})

test('uppercase and empty input are rejected with a reason', () => {
  const upper = planTarget({ target: 'Example-Plugin' })
  assert.equal(upper.ok, false)
  assert.match(upper.error, /not a valid npm package name/u)
  assert.equal(planTarget({ target: '' }).ok, false)
  assert.equal(planTarget({}).ok, false)
})

test('the upstream wrapper is stripped to its target', () => {
  assert.equal(targetFromInstallCommand('dsh plugin --profile web add example-plugin'), 'example-plugin')
  assert.equal(targetFromInstallCommand('dsh plugin --profile web add -w example-plugin'), 'example-plugin')
  assert.equal(targetFromInstallCommand('example-plugin'), 'example-plugin')
  assert.equal(targetFromInstallCommand(''), '')
})
