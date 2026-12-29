import { randomUUID } from 'node:crypto'
import { generateChallenges, loadDetector } from 'lmfpd-sdk'

const ROUTE = '/api/dsh-model-detect'
const MAX_BODY_BYTES = 32 * 1024
const PREPARE_TTL_MS = 15 * 60 * 1000

type Prepared = {
  expiresAt: number
  challenges: readonly Challenge[]
  job?: Job
}

type Challenge = { id: string; expected_count: number; prompt: string }
type Job = { replies: (string | null)[]; state: 'running' | 'done' | 'failed'; result?: unknown; message?: string }

const prepared = new Map<string, Prepared>()

function json(response: any, status: number, value: unknown): void {
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
  })
  response.end(JSON.stringify(value))
}

async function body(request: any): Promise<any> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += value.byteLength
    if (size > MAX_BODY_BYTES) throw new Error('Request body is too large')
    chunks.push(value)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return text === '' ? {} : JSON.parse(text)
}

function textFromChunk(chunk: any): string {
  return chunk?.type === 'text-delta' && typeof chunk.text === 'string' ? chunk.text : ''
}

function challengeView(challenge: any, index: number): Record<string, unknown> {
  return {
    index,
    prompt: typeof challenge.prompt === 'string' ? challenge.prompt : String(challenge.prompt ?? ''),
    expectedCount: Number(challenge.expected_count ?? challenge.expectedCount ?? 0),
  }
}

async function catalog(ctx: any): Promise<Record<string, unknown>> {
  const selection = ctx.agentDefaultModel.currentSelection()
  const providers = ctx.llm.listProviders()
  const providerModelsList = []
  for (const provider of providers) {
    const models = await ctx.llm.listModels(provider.id)
    providerModelsList.push({
      id: provider.id,
      name: provider.name,
      models: models.map((model: any) => ({ id: model.id, name: model.name })),
    })
  }
  const challengeSource = generateChallenges()
  const token = randomUUID()
  for (const [key, entry] of prepared) {
    if (entry.expiresAt < Date.now() && entry.job?.state !== 'running') prepared.delete(key)
  }
  prepared.set(token, {
    expiresAt: Date.now() + PREPARE_TTL_MS,
    challenges: challengeSource,
  })
  return {
    selection,
    progressProtocol: 'json-poll-v1',
    supportsParallel: true,
    providers: providerModelsList,
    token,
    challenges: challengeSource.map(challengeView),
  }
}

function getPrepared(token: unknown): Prepared {
  const entry = typeof token === 'string' ? prepared.get(token) : undefined
  if (!entry || (entry.expiresAt < Date.now() && entry.job?.state !== 'running')) throw new Error('样本已过期，请换一组提示词。')
  return entry
}

function modelRoute(input: any): { provider: string; model: string } {
  if (typeof input.provider !== 'string' || !input.provider || typeof input.model !== 'string' || !input.model) {
    throw new Error('请选择供应商和模型。')
  }
  return { provider: input.provider, model: input.model }
}

async function reasoning(ctx: any, input: any) {
  const { provider, model } = modelRoute(input)
  const info = await ctx.llm.resolveModelInfo(provider, model)
  return { efforts: info.reasoning?.efforts ?? [], defaultEffort: info.reasoning?.defaultEffort }
}

async function startJob(ctx: any, input: any) {
  const route = modelRoute(input)
  const entry = getPrepared(input.token)
  if (entry.job) throw new Error('这组样本已启动检测，请勿重复提交。')
  const effort = input.reasoningEffort
  if (effort !== undefined && (typeof effort !== 'string' || !effort)) throw new Error('思考强度无效。')
  if (input.parallel !== undefined && typeof input.parallel !== 'boolean') throw new Error('并发开关无效。')
  const parallel = input.parallel === true
  const job: Job = { replies: [], state: 'running' }
  entry.job = job
  void (async () => {
    try {
      const config = await ctx.llm.resolveCallConfig({ ...route, ...(effort === undefined ? {} : { reasoningEffort: effort }) })
      job.result = await run(ctx, { ...config, parallel }, (index, text) => {
        while (job.replies.length <= index) job.replies.push(null)
        job.replies[index] = text
      }, entry)
      job.state = 'done'
    } catch (error) {
      job.message = error instanceof Error ? error.message : '模型检测失败。'
      job.state = 'failed'
    } finally {
      entry.expiresAt = Date.now() + PREPARE_TTL_MS
    }
  })()
  return { started: true }
}

async function run(ctx: any, request: any, onReply?: (index: number, text: string) => void, jobEntry?: Prepared): Promise<Record<string, unknown>> {
  if (!jobEntry && (typeof request.token !== 'string' || typeof request.provider !== 'string' || typeof request.model !== 'string')) {
    throw new Error('Provider, model and prepared sample token are required')
  }
  const entry = jobEntry ?? getPrepared(request.token)
  if (!jobEntry) {
    if (entry.job) throw new Error('这组样本已启动检测，请勿重复提交。')
    prepared.delete(request.token)
  }
  async function runSample(challenge: Challenge, index: number) {
    let text = ''
    const stream = ctx.llm.stream({
      provider: request.provider,
      model: request.model,
      ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
      messages: [{ role: 'user', content: [{ type: 'text', text: challenge.prompt }] }],
      maxTokens: Math.max(1200, Number(challenge.expected_count ?? 300) * 5),
    })
    for await (const chunk of stream) {
      if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
        throw new Error(`样本 ${index + 1}：${chunk.reason.failure.message}`)
      }
      text += textFromChunk(chunk)
    }
    onReply?.(index, text)
    return { text, expected_count: challenge.expected_count }
  }
  const outputs = []
  if (jobEntry && request.parallel) {
    // 等待所有已发出的请求结束，保留先完成的回复，并按原样本顺序提交分析。
    const settled = await Promise.allSettled(entry.challenges.map(runSample))
    for (const sample of settled) {
      if (sample.status === 'rejected') throw sample.reason
      outputs.push(sample.value)
    }
  } else {
    for (const [index, challenge] of entry.challenges.entries()) outputs.push(await runSample(challenge, index))
  }
  const detector = await loadDetector()
  const analysis = detector.analyze(outputs)
  return {
    provider: request.provider,
    model: request.model,
    reasoningEffort: request.reasoningEffort,
    analysis,
    sampleCounts: outputs.map((output: any) => output.text.length),
  }
}

export const name = 'model-detect'

async function runWithProgress(scope: any, input: any, response: any): Promise<void> {
  response.writeHead(200, {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
  })
  response.flushHeaders()
  const send = (event: unknown) => response.write(`${JSON.stringify(event)}\n`)
  try {
    const value = await run(scope, input, (index, text) => send({ type: 'reply', index, text }))
    send({ type: 'result', value })
  } catch (error) {
    send({ type: 'error', message: error instanceof Error ? error.message : 'Model detection failed' })
  } finally {
    response.end()
  }
}

export function apply(ctx: any): void {
  ctx.inject(['webServer', 'llm', 'agentDefaultModel'], (scope: any) => {
    const handler = async (request: any, response: any) => {
      try {
        if (request.method !== 'POST') return json(response, 405, { ok: false, message: 'Method not allowed' })
        if (request.headers?.['content-type']?.split(';')[0].trim() !== 'application/json') {
          return json(response, 415, { ok: false, message: 'Expected application/json' })
        }
        const input = await body(request)
        if (input.action === 'run' && input.progress === true) return runWithProgress(scope, input, response)
        let value: unknown
        switch (input.action) {
          case 'catalog': value = await catalog(scope); break
          case 'reasoning': value = await reasoning(scope, input); break
          case 'start': value = await startJob(scope, input); break
          case 'status': {
            value = getPrepared(input.token).job
            if (!value) throw new Error('这组样本尚未启动检测。')
            break
          }
          case 'run': value = await run(scope, input); break
          default: return json(response, 400, { ok: false, message: 'Unknown action' })
        }
        return json(response, 200, { ok: true, value })
      } catch (error) {
        return json(response, 400, {
          ok: false,
          message: error instanceof Error ? error.message : 'Model detection failed',
        })
      }
    }
    scope.effect(() => scope.webServer.register({ kind: 'exact', path: ROUTE, handler }), 'model-detect route')
  })
}
