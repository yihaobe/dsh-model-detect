import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { access } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import React from 'react'

const root = new URL('..', import.meta.url)

test('构建产物和插件清单存在', async () => {
  const packageJson = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))
  assert.equal(packageJson.name, 'dsh-model-detect')
  assert.equal(packageJson.dsh.client.platform, 'web')
  await access(new URL('lib/host/index.js', root))
  await access(new URL('lib/client.js', root))
})

test('Host/Client 边界保持模型检测契约', async () => {
  const host = await readFile(new URL('lib/host/index.js', root), 'utf8')
  const client = await readFile(new URL('lib/client.js', root), 'utf8')
  assert.match(host, /dsh-model-detect/)
  assert.match(host, /generateChallenges/)
  assert.match(host, /llm\.stream/)
  assert.doesNotMatch(client, /lmfpd-sdk/)
  assert.match(client, /dsh-model-detect/)
  assert.match(client, /MODEL FINGERPRINT/)
  assert.match(client, /sidebar\.panellist/)
  assert.match(client, /name: "main"|name: 'main'/)
  assert.match(client, /var module = \{ exports: \{\} \};/)
  assert.match(client, /inject: \(\) => inject/)
  assert.doesNotMatch(client, /betterSidebar/)
})

test('Host 路由在注入作用域中加载目录并启动检测', async () => {
  const { apply } = await import('../lib/host/index.js')
  const selection = { provider: 'test-provider', model: 'test-model' }
  const provider = { id: selection.provider, name: '测试供应商' }
  const model = { id: selection.model, name: '测试模型' }
  const streamCalls = []
  let mockStream = () => { throw new Error('Stopped at stub stream') }
  let handler
  const scope = {
    agentDefaultModel: { currentSelection: () => selection },
    llm: {
      listProviders: () => [provider],
      async listModels(id) {
        assert.equal(id, provider.id)
        return [model]
      },
      stream(input) {
        streamCalls.push(input)
        // 停在模型调用边界，不访问真实供应商或下载参考库。
        return mockStream()
      },
    },
    webServer: { register(route) { handler = route.handler } },
    effect(register) { register() },
  }
  const outer = {
    inject(keys, applyScope) {
      assert.deepEqual(keys, ['webServer', 'llm', 'agentDefaultModel'])
      applyScope(scope)
    },
    get agentDefaultModel() { throw new Error('agentDefaultModel without inject') },
    get llm() { throw new Error('llm without inject') },
  }
  apply(outer)

  async function request(input, events = []) {
    const response = { events }
    await handler({
      method: 'POST', headers: { 'content-type': 'application/json' },
      async *[Symbol.asyncIterator]() { yield JSON.stringify(input) },
    }, {
      writeHead(status, headers) { Object.assign(response, { status, headers }) },
      flushHeaders() { response.flushed = true },
      write(text) { events.push(JSON.parse(text)) },
      end(text) { if (text !== undefined) response.body = JSON.parse(text) },
    })
    return response
  }

  const catalog = await request({ action: 'catalog' })
  assert.equal(catalog.status, 200, catalog.body.message)
  assert.equal(catalog.body.ok, true)
  const { value } = catalog.body
  assert.deepEqual(value.selection, selection)
  assert.deepEqual(value.providers, [{ ...provider, models: [model] }])
  assert.equal(value.challenges.length, 3)
  for (const challenge of value.challenges) {
    assert.ok(challenge.prompt.length > 0)
    assert.ok(challenge.expectedCount > 0)
  }
  assert.equal(streamCalls.length, 0)

  const run = await request({ action: 'run', token: value.token, ...selection })
  assert.equal(run.body.message, 'Stopped at stub stream')
  assert.equal(streamCalls.length, 1)
  assert.equal(streamCalls[0].messages[0].content[0].text, value.challenges[0].prompt)

  const events = []
  const progressCatalog = await request({ action: 'catalog' })
  let firstReplySentBeforeNextRequest = false
  mockStream = () => {
    const index = streamCalls.length - 2
    if (index === 2) {
      firstReplySentBeforeNextRequest = events.length === 2
      throw new Error('Third sample failed')
    }
    return (async function* () {
      yield { type: 'text-delta', text: `样本 ${index + 1}：` }
      yield { type: 'text-delta', text: '\n123' }
    })()
  }
  const progress = await request({ action: 'run', progress: true, token: progressCatalog.body.value.token, ...selection }, events)
  assert.equal(progress.status, 200)
  assert.match(progress.headers['Content-Type'], /^application\/x-ndjson/)
  assert.equal(progress.flushed, true)
  assert.equal(firstReplySentBeforeNextRequest, true)
  assert.deepEqual(events, [
    { type: 'reply', index: 0, text: '样本 1：\n123' },
    { type: 'reply', index: 1, text: '样本 2：\n123' },
    { type: 'error', message: 'Third sample failed' },
  ])
})

test('JSON 进度逐组返回回复，并使用解析后的思考强度', async () => {
  const { apply } = await import('../lib/host/index.js')
  const route = { provider: 'test-provider', model: 'test-model' }
  const efforts = [{ id: 'low', name: '低' }, { id: 'high', name: '高' }]
  let handler
  let releaseSecond
  const second = new Promise(resolve => { releaseSecond = resolve })
  const resolved = []
  const calls = []
  apply({ inject(_keys, callback) {
    callback({
      effect(register) { register() },
      webServer: { register(definition) { handler = definition.handler } },
      agentDefaultModel: { currentSelection: () => route },
      llm: {
        listProviders: () => [],
        resolveModelInfo: async () => ({ reasoning: { efforts, defaultEffort: 'low' } }),
        async resolveCallConfig(config) {
          resolved.push(config)
          return { ...config, reasoningEffort: config.reasoningEffort ?? 'low' }
        },
        async *stream(input) {
          const index = calls.push(input) - 1
          if (index === 0) yield { type: 'text-delta', text: '12, 34' }
          else {
            if (index === 1) await second
            yield { type: 'finish', reason: { kind: 'error', failure: { message: '模拟失败' } } }
          }
        },
      },
    })
  } })

  async function request(input) {
    const result = {}
    await handler({
      method: 'POST', headers: { 'content-type': 'application/json' },
      async *[Symbol.asyncIterator]() { yield JSON.stringify(input) },
    }, {
      writeHead(status, headers) { Object.assign(result, { status, headers }) },
      end(text) { result.body = JSON.parse(text) },
    })
    return result
  }
  const reasoning = await request({ action: 'reasoning', ...route })
  assert.deepEqual(reasoning.body.value, { efforts, defaultEffort: 'low' })
  const { body: { value: catalog } } = await request({ action: 'catalog' })
  assert.equal(catalog.progressProtocol, 'json-poll-v1')
  const token = catalog.token
  const start = await request({ action: 'start', token, ...route, reasoningEffort: 'high' })
  assert.deepEqual(start.body.value, { started: true })
  try {
    await new Promise(resolve => setImmediate(resolve))
    const status = await request({ action: 'status', token })
    assert.match(status.headers['Content-Type'], /^application\/json/)
    assert.deepEqual(status.body.value, { state: 'running', replies: ['12, 34'] })
    assert.equal((await request({ action: 'start', token, ...route })).status, 400)
    assert.deepEqual(calls.map(call => call.reasoningEffort), ['high', 'high'])
  } finally {
    releaseSecond()
  }
  await new Promise(resolve => setImmediate(resolve))
  const terminal = await request({ action: 'status', token })
  assert.deepEqual(terminal.body.value, { state: 'failed', replies: ['12, 34'], message: '样本 2：模拟失败' })
  const { body: { value: next } } = await request({ action: 'catalog' })
  await request({ action: 'start', token: next.token, ...route })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(resolved, [{ ...route, reasoningEffort: 'high' }, route])
  assert.equal(calls.at(-1).reasoningEffort, 'low')
})

test('Client 在原生侧栏注册可随主题变色的 SVG 图标', async () => {
  const source = await readFile(new URL('lib/client.js', root), 'utf8')
  let plugin
  runInNewContext(source, { window: { __ModuleLoader__: { load({ id, factory }) {
    assert.equal(id, 'dsh-model-detect')
    plugin = factory(name => {
      assert.equal(name, 'react')
      return React
    })
  } } } })
  assert.deepEqual([...plugin.inject], ['slots'])
  const slots = new Map()
  plugin.apply({ effect: register => register(), slots: {
    inject(_name, register) { register() },
    register(options, render) { slots.set(options.name, { options, render }) },
  } })
  assert.equal(slots.get('main').options.key, 'dsh-model-detect')
  const { options, render } = slots.get('sidebar.panellist')
  assert.equal(options.id, 'dsh-model-detect')
  const icon = render({ size: 20 })
  assert.equal(icon.type, 'svg')
  assert.equal(icon.props.width, 20)
  assert.equal(icon.props.height, 20)
  assert.equal(icon.props.stroke, 'currentColor')
  assert.equal(render({}).props.width, 18)
})
