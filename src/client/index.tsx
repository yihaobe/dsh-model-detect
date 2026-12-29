import { createElement as h, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import styles from './styles.css'

function mountStyles(): () => void {
  if (typeof document === 'undefined') return () => {}
  const style = document.createElement('style')
  style.dataset.dshModelDetectStyle = ''
  style.textContent = styles
  document.head.append(style)
  return () => style.remove()
}

type Model = { id: string; name: string }
type Provider = { id: string; name: string; models: Model[] }
type Challenge = { index: number; prompt: string; expectedCount: number }
type Catalog = { selection: { provider?: string; model?: string }; providers: Provider[]; token: string; challenges: Challenge[]; progressProtocol?: string; supportsParallel?: boolean }
type Reasoning = { efforts: { id: string; name: string }[]; defaultEffort?: string }

async function call<T>(payload: Record<string, unknown>): Promise<T> {
  const response = await fetch('/api/dsh-model-detect', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const value = await response.json().catch(() => null) as { ok?: boolean; value?: T; message?: string } | null
  if (!value) throw new Error(`检测接口未返回 JSON（HTTP ${response.status}）。`)
  if (!response.ok || value.ok !== true || value.value === undefined) throw new Error(value.message ?? '模型检测请求失败')
  return value.value
}

type Candidate = { display_name?: string; model?: string; name?: string; probability?: number }
type DetectionResult = { provider: string; model: string; reasoningEffort?: string; analysis?: { results?: Candidate[]; decision?: string } }
type JobStatus = { replies: (string | null)[]; state: 'running' | 'done' | 'failed'; result?: DetectionResult; message?: string }
type HistoryRecord = { id: string; savedAt: number; parallel: boolean; result: DetectionResult }
const HISTORY_KEY = 'dsh-model-detect.history.v1'

function readHistory(): HistoryRecord[] {
  const records: unknown = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]')
  return Array.isArray(records) ? records.filter(record =>
    record && typeof record.id === 'string' && Number.isFinite(record.savedAt) &&
    typeof record.result?.provider === 'string' && typeof record.result?.model === 'string',
  ) : []
}

function candidateName(item?: Candidate): string {
  return item?.display_name || item?.model || item?.name || '无候选结果'
}

function Result({ result }: { result: DetectionResult }): ReactNode {
  const analysis = result.analysis ?? {}
  const ranking = Array.isArray(analysis.results) ? analysis.results.slice(0, 8) : []
  const top = ranking[0]
  return h('div', { className: 'md-result' },
    h('div', { className: 'md-result-hero' },
      h('div', { className: 'md-kicker' }, '检测结果'),
      h('div', { className: 'md-prediction' }, candidateName(top)),
      h('div', { className: 'md-result-meta' }, `${result.provider} / ${result.model}`),
      h('div', { className: 'md-confidence' }, top?.probability == null ? '—' : `${(top.probability * 100).toFixed(1)}%`),
    ),
    h('div', { className: 'md-decision' }, `状态：${analysis.decision ?? 'unknown'}`),
    ranking.length > 0 && h('div', { className: 'md-ranking' },
      h('div', { className: 'md-section-title' }, '候选排名'),
      ...ranking.map((item, index) => h('div', { className: 'md-rank', key: index },
        h('span', { className: 'md-rank-index' }, String(index + 1)),
        h('span', { className: 'md-rank-name' }, candidateName(item)),
        h('span', { className: 'md-rank-score' }, item.probability == null ? '—' : `${(Number(item.probability) * 100).toFixed(1)}%`),
      )),
    ),
  )
}

function SampleCard({ challenge, reply, busy }: { challenge: Challenge; reply?: string; busy: boolean }): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const [copyLabel, setCopyLabel] = useState('复制')
  const number = challenge.index + 1
  const status = reply === undefined ? busy ? '等待回复' : '未检测' : reply ? '已回填' : '无文本'
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(challenge.prompt)
      setCopyLabel('已复制')
    } catch {
      setCopyLabel('复制失败')
    }
  }
  return h('article', { className: 'md-sample' },
    h('header', { className: 'md-sample-top' },
      h('h3', null, `样本 ${number}`),
      h('span', { className: 'md-status', 'data-complete': Boolean(reply), role: 'status' }, status),
    ),
    h('div', { className: 'md-prompt-section' },
      h('div', { className: 'md-prompt-top' },
        h('span', null, '提示词'),
        h('button', { className: 'md-link', type: 'button', onClick: () => void copy() },
          h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.75, 'aria-hidden': true },
            h('rect', { x: 8, y: 8, width: 12, height: 12, rx: 2 }),
            h('path', { d: 'M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2' })),
          copyLabel),
      ),
      h('p', { className: `md-prompt${expanded ? ' md-prompt-expanded' : ''}` }, challenge.prompt),
      h('button', { className: 'md-link', type: 'button', 'aria-expanded': expanded, onClick: () => setExpanded(!expanded) },
        expanded ? '收起' : '展开', h('span', { 'aria-hidden': true }, expanded ? '⌃' : '⌄')),
    ),
    h('label', { className: 'md-reply' },
      h('span', null, '回复'),
      h('textarea', {
        'aria-label': `样本 ${number} 的模型回复`,
        readOnly: true,
        rows: 8,
        value: reply ?? '',
        placeholder: reply === '' ? '模型未返回文本' : '模型回复完成后自动回填',
      }),
    ),
    h('div', { className: 'md-sample-meta' }, `目标：${challenge.expectedCount} 个数字`),
  )
}

function ModelDetectView(): ReactNode {
  const [catalog, setCatalog] = useState<Catalog | null>(null)
  const [provider, setProvider] = useState('')
  const [model, setModel] = useState('')
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [used, setUsed] = useState(false)
  const [effort, setEffort] = useState('')
  const [parallel, setParallel] = useState(false)
  const [page, setPage] = useState<'detect' | 'history'>('detect')
  const [history, setHistory] = useState<HistoryRecord[]>([])
  const [storageError, setStorageError] = useState('')
  const [reasoning, setReasoning] = useState<{ provider: string; model: string; value?: Reasoning } | null>(null)
  const [error, setError] = useState('')
  const [result, setResult] = useState<DetectionResult | null>(null)
  const [replies, setReplies] = useState<(string | null)[]>([])

  const selectedProvider = useMemo(() => catalog?.providers.find(item => item.id === provider), [catalog, provider])
  const compatible = catalog?.progressProtocol === 'json-poll-v1'
  const modelReasoning = reasoning?.provider === provider && reasoning.model === model ? reasoning : null
  const options = modelReasoning?.value?.efforts ?? []
  const defaultId = modelReasoning?.value?.defaultEffort
  const defaultLabel = options.find(option => option.id === defaultId)?.name ?? defaultId

  useEffect(mountStyles, [])

  useEffect(() => {
    void call<Catalog>({ action: 'catalog' }).then(value => {
      setCatalog(value)
      const nextProvider = value.selection.provider ?? value.providers[0]?.id ?? ''
      const nextModels = value.providers.find(item => item.id === nextProvider)?.models ?? []
      setProvider(nextProvider)
      setModel(value.selection.model ?? nextModels[0]?.id ?? '')
    }).catch(reason => setError(reason instanceof Error ? reason.message : String(reason)))
  }, [])

  useEffect(() => {
    if (!compatible || !provider || !model) return
    let active = true
    setEffort('')
    setReasoning(null)
    void call<Reasoning>({ action: 'reasoning', provider, model }).then(
      value => { if (active) setReasoning({ provider, model, value }) },
      () => { if (active) setReasoning({ provider, model }) },
    )
    return () => { active = false }
  }, [compatible, provider, model])

  useEffect(() => {
    if (!busy || !catalog) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const status = await call<JobStatus>({ action: 'status', token: catalog.token })
        if (!active) return
        setReplies(status.replies)
        if (status.state === 'running') timer = setTimeout(() => void poll(), 1000)
        else {
          if (status.state === 'done' && status.result) {
            setResult(status.result)
            try {
              const record = { id: catalog.token, savedAt: Date.now(), parallel, result: status.result }
              const records = [record, ...readHistory().filter(item => item.id !== record.id)].slice(0, 100)
              localStorage.setItem(HISTORY_KEY, JSON.stringify(records))
              setHistory(records)
              setStorageError('')
            } catch {
              setStorageError('未能保存本次检测结果，请检查浏览器的本地存储设置。')
            }
          }
          else setError(status.message ?? '模型检测失败。')
          setBusy(false)
        }
      } catch (reason) {
        if (!active) return
        setError(reason instanceof Error ? reason.message : String(reason))
        setBusy(false)
      }
    }
    if (used) void poll()
    return () => { active = false; clearTimeout(timer) }
  }, [busy, catalog, used, parallel])

  const refresh = async (): Promise<void> => {
    if (busy || refreshing) return
    setRefreshing(true)
    setError('')
    try {
      setCatalog(await call<Catalog>({ action: 'catalog' }))
      setUsed(false)
      setReplies([])
      setResult(null)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setRefreshing(false)
    }
  }

  const start = async (): Promise<void> => {
    if (!catalog || !compatible || !provider || !model || busy || refreshing || used) return
    setBusy(true)
    setError('')
    setResult(null)
    setReplies([])
    try {
      await call({ action: 'start', token: catalog.token, provider, model, parallel: parallel && catalog.supportsParallel === true, reasoningEffort: options.some(option => option.id === effort) ? effort : undefined })
      setUsed(true)
    }
    catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      setBusy(false)
      setUsed(true)
    }
  }

  const openHistory = () => {
    try { setHistory(readHistory()) }
    catch { setHistory([]); setStorageError('无法读取本地检测历史。') }
    setPage('history')
  }

  return h('div', { className: 'md-root' },
    h('div', { className: 'md-header' },
      h('div', { className: 'md-eyebrow' }, 'MODEL FINGERPRINT'),
      h('h2', null, '模型检测'),
      h('p', null, '用三组独立样本识别当前接口背后的模型。'),
    ),
    h('nav', { className: 'md-pages', 'aria-label': '模型检测导航', style: { display: 'flex', gap: 8, maxWidth: 1440, margin: '0 auto 12px' } },
      h('button', { className: 'md-secondary', type: 'button', 'aria-pressed': page === 'detect', onClick: () => setPage('detect') }, '模型检测'),
      h('button', { className: 'md-secondary', type: 'button', 'aria-pressed': page === 'history', onClick: openHistory }, '检测历史'),
    ),
    storageError && h('div', { className: 'md-error', role: 'alert' }, storageError),
    page === 'history' ? h('section', { className: 'md-body', 'aria-label': '检测历史' },
      history.length === 0 ? h('div', { className: 'md-card' }, '暂无本地检测记录。') : history.map(record =>
        h('details', { className: 'md-card', key: record.id },
          h('summary', null, `${new Date(record.savedAt).toLocaleString()} · ${record.result.provider} / ${record.result.model} → ${candidateName(record.result.analysis?.results?.[0])}`),
          h('p', { className: 'md-hint' }, `${record.parallel ? '并发' : '串行'} · 思考强度：${record.result.reasoningEffort ?? '未指定'}`),
          h(Result, { result: record.result }),
        )),
    ) : h('div', { className: 'md-body' },
    error && h('div', { className: 'md-error', role: 'alert' }, error),
    catalog && !compatible && h('div', { className: 'md-error', role: 'alert' }, 'Host 尚未加载支持进度查询的插件版本。请重启后刷新；本页面不会发送检测请求。'),
    !catalog && !error && h('div', { className: 'md-loading' }, '正在生成检测样本…'),
    catalog && h('div', { className: 'md-body' },
      h('div', { className: 'md-card md-picker' },
        h('div', { className: 'md-card-title' }, '选择检测对象'),
        h('label', null, '供应商', h('select', { disabled: busy, value: provider, onChange: (event: any) => {
          const next = event.target.value
          setProvider(next)
          setModel(catalog.providers.find(item => item.id === next)?.models[0]?.id ?? '')
        } }, ...catalog.providers.map(item => h('option', { value: item.id, key: item.id }, item.name ?? item.id)))),
        h('label', null, '模型', h('select', { disabled: busy, value: model, onChange: (event: any) => setModel(event.target.value) }, ...(selectedProvider?.models ?? []).map(item => h('option', { value: item.id, key: item.id }, item.name ?? item.id)))),
        h('label', null, '思考强度', h('select', { disabled: busy || options.length === 0, value: effort, onChange: (event: any) => setEffort(event.target.value) },
          h('option', { value: '' }, defaultLabel ? `使用模型默认 · ${defaultLabel}` : compatible && provider && model && !modelReasoning ? '正在读取模型能力…' : '使用模型默认（未指定）'),
          ...options.map(option => h('option', { value: option.id, key: option.id }, option.name)))),
        h('label', null, '请求方式',
          h('span', { style: { display: 'flex', alignItems: 'center', gap: 6, minHeight: 35 } },
            h('input', { type: 'checkbox', role: 'switch', checked: parallel && catalog.supportsParallel === true, disabled: busy || !catalog.supportsParallel, onChange: (event: any) => setParallel(event.target.checked), 'aria-label': '并发请求' }),
            '并发请求',
          ),
        ),
        h('div', { className: 'md-actions', style: { paddingTop: 0, gridColumn: '-2 / -1' } },
          h('button', { className: 'md-secondary', type: 'button', disabled: busy || refreshing, onClick: () => void refresh() }, refreshing ? '正在换题…' : '换一组提示词'),
          h('button', { className: 'md-primary', type: 'button', disabled: !compatible || busy || refreshing || used || !provider || !model || !modelReasoning, onClick: () => void start() },
            busy ? '检测进行中…' : used ? '换一组后可再检测' : '开始检测'),
        ),
      ),
      h('section', { className: 'md-samples', 'aria-label': '检测样本' },
        h('div', { className: 'md-sample-grid' }, ...catalog.challenges.map(challenge => h(SampleCard, {
          key: `${catalog.token}:${challenge.index}`, challenge, reply: replies[challenge.index] ?? undefined, busy,
        }))),
        h('div', { className: 'md-actions' },
          h('div', { className: 'md-hint' }, '检测会发起 3 次独立模型请求，结果不会写入当前会话。'),
        ),
      ),
      result && h(Result, { result }),
    ),
    ),
  )
}

function ModelDetectIcon({ size = 18 }: { size?: number } = {}): ReactNode {
  return h('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true, focusable: 'false',
  },
  h('path', { d: 'M8 4H5a1 1 0 0 0-1 1v3m12-4h3a1 1 0 0 1 1 1v3M4 16v3a1 1 0 0 0 1 1h3m8 0h3a1 1 0 0 0 1-1v-3' }),
  h('path', { d: 'M5 12h4l2-4 3 8 2-4h3' }))
}

export function apply(ctx: any): void {
  // The current shell exposes the left-rail panel list and the corresponding
  // keyed main-panel seat. Register through slot injection so older shells
  // without these seats simply omit the feature instead of breaking startup.
  ctx.slots.inject('main', () => ctx.slots.register(
    { name: 'main', key: 'dsh-model-detect' },
    () => h(ModelDetectView),
  ))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
    {
      name: 'sidebar.panellist',
      id: 'dsh-model-detect',
      label: '模型检测',
      order: 30,
    },
    ModelDetectIcon,
  ))
}

export const inject = ['slots']
