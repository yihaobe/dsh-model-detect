import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import React from 'react'
import { act, create } from 'react-test-renderer'

// 运行实际构建的客户端；仅替换 Host、浏览器存储和计时器，不调用供应商。
async function setup(t) {
  const requests = []
  const timers = new Set()
  const history = []
  const start = Promise.withResolvers()
  const selection = { provider: 'p', model: 'm' }
  let status = { state: 'running', replies: ['第一组'] }
  let plugin, render, view, dispose
  runInNewContext(await readFile(new URL('../lib/client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load({ factory }) { plugin = factory(() => React) } } },
    localStorage: {
      getItem: () => history.at(-1) ?? null,
      setItem: (_, value) => history.push(value),
    },
    setTimeout(fn) { timers.add(fn); return fn },
    clearTimeout(fn) { timers.delete(fn) },
    async fetch(_, { body }) {
      const request = JSON.parse(body)
      requests.push(request)
      const value = await ({
        catalog: {
          selection, providers: [{ id: 'p', models: [{ id: 'm' }] }],
          progressProtocol: 'json-poll-v1', supportsParallel: true,
          token: `token-${requests.length}`,
          challenges: [0, 1, 2].map(index => ({ index, prompt: `题目${index}`, expectedCount: 1 })),
        },
        reasoning: { efforts: [{ id: 'high', name: '高' }] },
        start: start.promise, status,
      })[request.action]
      return { ok: true, json: async () => ({ ok: true, value }) }
    },
  })
  plugin.apply({
    effect(register) { dispose = register() },
    slots: {
      inject(_, register) { register() },
      register({ name }, component) { if (name === 'main') render = component },
    },
  })
  const mount = () => act(async () => { view = create(render()) })
  const leave = () => act(async () => { view.unmount() })
  const all = type => view.root.findAllByType(type)
  const button = text => all('button').find(item => item.children[0] === text)
  t.after(async () => { await leave(); dispose() })
  await mount()
  await act(async () => {
    all('select')[2].props.onChange({ target: { value: 'high' } })
    all('input')[0].props.onChange({ target: { checked: true } })
  })
  await act(async () => { button('开始检测').props.onClick() })
  return {
    mount, leave, all, button, requests, history, timers, dispose,
    confirm: () => act(async () => { start.resolve({ started: true }) }),
    finish: async next => {
      assert.equal(timers.size, 1)
      status = next
      const [tick] = timers
      timers.delete(tick)
      await act(async () => { tick() })
    },
  }
}

test('提交中切走，返回继续显示原样本；离开期间完成只保存一次', async t => {
  const ui = await setup(t)
  await ui.leave()
  await ui.mount()
  assert.ok(ui.button('检测进行中…').props.disabled)
  await ui.leave()
  await ui.confirm()
  await ui.mount()
  assert.equal(ui.all('select')[2].props.value, 'high')
  assert.equal(ui.all('input')[0].props.checked, true)
  assert.equal(ui.all('textarea')[0].props.value, '第一组')
  await ui.leave()
  const replies = ['第一组', '第二组', '第三组']
  await ui.finish({ state: 'done', replies, result: { provider: 'p', model: 'm' } })
  assert.equal(ui.history.length, 1)
  assert.equal(JSON.parse(ui.history[0])[0].parallel, true)
  await ui.mount()
  assert.deepEqual(ui.all('textarea').map(item => item.props.value), replies)
  assert.ok(ui.all('div').some(item => item.props.className === 'md-result-hero'))
  assert.deepEqual(ui.requests.filter(r => r.action !== 'reasoning').map(r => [r.action, r.token]), [
    ['catalog', undefined], ['start', 'token-1'], ['status', 'token-1'], ['status', 'token-1'],
  ])
  assert.equal(ui.timers.size, 0)
  await act(async () => { ui.button('换一组提示词').props.onClick() })
  assert.equal(ui.all('textarea')[0].props.value, '')
  assert.equal(ui.button('开始检测').props.disabled, false)
})

test('后台失败保留已完成回复和错误，不重复提交或写入成功历史', async t => {
  const ui = await setup(t)
  await ui.confirm()
  await ui.leave()
  await ui.finish({ state: 'failed', replies: ['第一组'], message: '模拟失败' })
  await ui.mount()
  assert.equal(ui.all('textarea')[0].props.value, '第一组')
  assert.equal(ui.all('div').find(item => item.props.role === 'alert').children[0], '模拟失败')
  assert.equal(ui.history.length, 0)
  assert.equal(ui.timers.size, 0)
})

test('离开页面保留轮询，卸载插件才清理计时器', async t => {
  const ui = await setup(t)
  await ui.confirm()
  await ui.leave()
  assert.equal(ui.timers.size, 1)
  ui.dispose()
  assert.equal(ui.timers.size, 0)
})
