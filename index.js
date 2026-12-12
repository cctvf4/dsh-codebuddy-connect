/**
 * dsh-codebuddy — 把 CodeBuddy 的模型清单接成 DSH 的实时供应商。
 *
 * 设计要点（和旧的手写 YAML 相比）：
 *   1. 模型清单来自桥接的 GET /v1/models，不再手抄 id / 倍率 / 上下文——上游加模型自动出现。
 *   2. 只暴露真的能用的模型（支持工具调用、按配置过滤、去重、按价格排序）。
 *   3. 上下文与输出上限取上游真值，而不是永远写 60000 / 32000。
 *   4. 桥接没起时按需拉起（pythonw cb_bridge.py --quiet），不用再双击 bat。
 *   5. 零依赖、不 import 任何 DSH 包，靠鸭子类型挂到 llm 服务上，跨版本更稳。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

export const name = 'dsh-codebuddy'
export const inject = ['llm']

const DEFAULTS = {
  provider: 'codebuddy',
  providerName: 'CodeBuddy · 五观',
  bridgeUrl: 'http://127.0.0.1:18900',
  token: '',
  mode: 'model', // model = 裸模型快路径；agent = 桥接端完整 agent（整单委派）
  refreshMs: 30_000,
  requestTimeoutMs: 8_000,
  timeoutMs: 600_000,
  contextWindow: 60_000,
  maxOutputTokens: 16_384,
  maxImageBytes: 4 * 1024 * 1024,
  includeFree: true,
  maxRate: null,
  pin: ['deepseek-v4.1-flash'],
  modelIds: [],
  exclude: [],
  autoStart: true,
  bridgeScript: '',
  pythonPath: '',
  nodePath: '',
}

/* ------------------------------------------------------------------ */
/* plugin entry                                                        */
/* ------------------------------------------------------------------ */

export function apply(ctx, config) {
  try {
    const settings = resolveSettings(config)
    const adapter = new CodeBuddyAdapter(settings, ctx)
    ctx.llm.registerAdapter([settings.provider], adapter)
    ctx.logger?.info?.(
      `[dsh-codebuddy] provider "${settings.provider}" → ${settings.bridgeUrl}`,
    )
    // 开机自检：写一份状态文件（供排错/验收用），失败也不阻塞加载。
    void adapter
      .probe()
      .then((catalog) => recordState({ ok: true, ...catalog }))
      .catch((error) => recordState({ ok: false, error: String(error?.message || error) }))
  } catch (error) {
    // 注册失败不该拖垮整个 DSH：记日志，其他供应商照常工作。
    recordState({ ok: false, error: String(error?.message || error) })
    ctx.logger?.error?.('[dsh-codebuddy] failed to register adapter', error)
  }
}

/* ------------------------------------------------------------------ */
/* boot record —— 证明插件真的被加载了（~/.dsh/dsh-codebuddy.json）     */
/* ------------------------------------------------------------------ */

function statePath() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'dsh-codebuddy.json')
}

function recordState(payload) {
  try {
    const file = statePath()
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(
      file,
      `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...payload }, null, 2)}\n`,
      'utf8',
    )
  } catch {
    /* 状态文件写不了就算了，不能影响加载 */
  }
}

/* ------------------------------------------------------------------ */
/* adapter                                                             */
/* ------------------------------------------------------------------ */

export class CodeBuddyAdapter {
  constructor(settings, ctx) {
    this.settings = settings
    this.ctx = ctx
    this.cache = null
    this.inflight = null
    this.starting = null
    this.hasAttachments = Boolean(ctx?.get?.('attachments'))
  }

  providerInfo(provider) {
    return { id: provider, name: this.settings.providerName }
  }

  providerRetryPolicy() {
    return undefined
  }

  imageRequestPricing() {
    return undefined
  }

  /**
   * Identity image projection: this adapter forwards whatever the harness
   * normalized (data URL, same pixels), so the request target is the input.
   */
  imageRequestTarget(provider, model, image) {
    return {
      width: image?.width,
      height: image?.height,
      maxBytes: image?.bytes,
    }
  }

  async listModels(provider) {
    const entries = await this.catalog()
    return entries.map((entry) => this.listInfo(provider, entry))
  }

  async resolveModel(provider, model, signal) {
    const entry = await this.findEntry(model, signal)
    return this.resolveInfo(provider, entry)
  }

  async prepareCall(provider, model, signal) {
    const entry = await this.findEntry(model, signal)
    const info = this.resolveInfo(provider, entry)
    return {
      model: info,
      stream: (options) => this.stream(entry, options),
    }
  }

  /* -------------------------- catalog ---------------------------- */

  async catalog(signal) {
    const { refreshMs } = this.settings
    if (this.cache && Date.now() - this.cache.at < refreshMs) return this.cache.entries
    if (this.inflight) return this.inflight
    const run = (async () => {
      let raw
      try {
        raw = await this.fetchCatalog(signal)
      } catch (error) {
        if (!(await this.startBridge())) throw error
        raw = await this.fetchCatalog(signal)
      }
      const entries = this.prepare(raw)
      if (!entries.length) {
        throw new Error(
          'CodeBuddy 桥接没有返回可用模型：检查 `codebuddy` 登录状态与 provider/exclude/maxRate 配置',
        )
      }
      this.cache = { at: Date.now(), entries }
      return entries
    })()
    this.inflight = run
    try {
      return await run
    } finally {
      if (this.inflight === run) this.inflight = null
    }
  }

  async fetchCatalog(signal) {
    const res = await this.request(
      `${this.settings.bridgeUrl}/v1/models`,
      { method: 'GET' },
      signal,
      this.settings.requestTimeoutMs,
    )
    if (!res.ok) throw await bridgeHttpError(res)
    const body = await res.json()
    const list = Array.isArray(body?.data)
      ? body.data
      : Array.isArray(body?.models)
        ? body.models
        : []
    return list.filter((entry) => entry && typeof entry.id === 'string' && entry.id)
  }

  prepare(raw) {
    const { includeFree, maxRate, modelIds, exclude, pin } = this.settings
    const excludeExact = new Set(exclude.filter((x) => !x.endsWith('*')))
    const excludePrefix = exclude.filter((x) => x.endsWith('*')).map((x) => x.slice(0, -1))
    const allow = new Set(modelIds)
    const seen = new Set()
    const entries = []
    for (const entry of raw) {
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      if (allow.size && !allow.has(entry.id)) continue
      if (excludeExact.has(entry.id)) continue
      if (excludePrefix.some((prefix) => entry.id.startsWith(prefix))) continue
      if (entry.supports_tools === false) continue
      if (!includeFree && entry.free === true) continue
      const rate = rateOf(entry)
      if (maxRate !== null && rate !== null && rate > maxRate) continue
      entries.push(entry)
    }
    const pinned = []
    for (const id of pin) {
      const index = entries.findIndex((entry) => entry.id === id)
      if (index >= 0) pinned.push(entries.splice(index, 1)[0])
    }
    entries.sort((a, b) => {
      const ra = rateOf(a)
      const rb = rateOf(b)
      if (ra !== rb) return (ra ?? Infinity) - (rb ?? Infinity)
      return displayName(a).localeCompare(displayName(b), 'zh-CN')
    })
    return [...pinned, ...entries]
  }

  async findEntry(model, signal) {
    let entries = await this.catalog(signal)
    let entry = entries.find((item) => item.id === model)
    if (!entry) {
      this.cache = null // 上游可能刚换过清单，强刷一次
      entries = await this.catalog(signal)
      entry = entries.find((item) => item.id === model)
    }
    if (!entry) {
      const available = entries.map((item) => item.id).join(', ')
      throw new Error(
        `CodeBuddy 当前没有模型 "${model}"。可用：${available}`,
      )
    }
    return entry
  }

  listInfo(provider, entry) {
    return {
      provider,
      id: entry.id,
      name: displayName(entry),
      description: describe(entry),
      inputModalities: this.inputModalities(entry),
    }
  }

  resolveInfo(provider, entry) {
    const contextWindow = Number(entry.context_length) || this.settings.contextWindow
    const rawMax = Number(entry.max_output_tokens) || this.settings.maxOutputTokens
    const defaultMaxTokens = Math.max(
      1,
      Math.min(rawMax, this.settings.maxOutputTokens, contextWindow),
    )
    return {
      ...this.listInfo(provider, entry),
      context: { contextWindow },
      defaultMaxTokens,
    }
  }

  inputModalities(entry) {
    // 桥接是「文本 prompt → agent」，图片靠落盘让 CLI 自己读，前提是有附件服务。
    if (this.hasAttachments && entry.supports_images !== false) return ['text', 'image']
    return ['text']
  }

  /* --------------------------- stream ---------------------------- */

  async *stream(entry, options) {
    const settings = this.settings
    const images = await this.resolveImages(options.messages, options.signal)
    const messages = this.toOpenAiMessages(options, images)
    if (!messages.length) throw new Error('CodeBuddy 请求缺少可发送的消息')

    const body = {
      model: entry.id,
      messages,
      stream: true,
      mode: settings.mode,
      timeout: Math.round(settings.timeoutMs / 1000),
    }
    const tools = toOpenAiTools(options.tools)
    if (tools.length) body.tools = tools
    const maxTokens = Number.isFinite(options.maxTokens)
      ? Math.min(options.maxTokens, this.resolveInfo(this.settings.provider, entry).defaultMaxTokens)
      : undefined
    if (maxTokens) body.max_tokens = maxTokens
    if (typeof options.temperature === 'number') body.temperature = options.temperature
    if (Array.isArray(options.stop) && options.stop.length) body.stop = options.stop

    const ctrl = new AbortController()
    const timer = setTimeout(
      () => ctrl.abort(new Error('CodeBuddy 请求超时')),
      settings.timeoutMs,
    )
    const signal = combineSignals([options.signal, ctrl.signal])
    try {
      let res
      try {
        res = await this.postChat(body, signal)
      } catch (error) {
        if (options.signal?.aborted) throw error
        if (!(await this.startBridge())) {
          throw new Error(
            `连不上 CodeBuddy 桥接 ${settings.bridgeUrl}：` +
              (settings.autoStart
                ? '自动启动失败（检查 bridgeScript / pythonPath / nodePath）'
                : '自动启动未开启（autoStart: false）') +
              `。原始错误：${error.message}`,
          )
        }
        res = await this.postChat(body, signal)
      }
      if (!res.ok) throw await bridgeHttpError(res)
      yield* this.parseStream(res)
    } finally {
      clearTimeout(timer)
    }
  }

  async postChat(body, signal) {
    try {
      return await this.request(
        `${this.settings.bridgeUrl}/v1/chat/completions`,
        {
          method: 'POST',
          body: JSON.stringify(body),
          headers: { 'content-type': 'application/json' },
        },
        signal,
        this.settings.timeoutMs,
      )
    } catch (error) {
      throw new Error(
        `CodeBuddy 桥接请求失败（${this.settings.bridgeUrl}）：${error.message}。` +
          '桥接活着但发不出请求时，多半是它拉不起 CLI —— 检查 node 是否在 PATH、' +
          '`codebuddy` 是否已登录，或用 nodePath 指定 node.exe。',
      )
    }
  }

  async *parseStream(res) {
    if (!res.body) throw new Error('CodeBuddy 桥接没有返回响应体')
    const reader = res.body.getReader()
    const decoder = new TextDecoder('utf-8')
    let buffer = ''
    let text = ''
    let textStarted = false
    let finishedText = false
    const calls = []
    let finishReason = null
    let usage = null
    let done = false

    try {
      while (!done) {
        const chunk = await reader.read()
        if (chunk.done) break
        buffer += decoder.decode(chunk.value, { stream: true })
        buffer = buffer.replace(/\r\n/g, '\n')
        let boundary
        while ((boundary = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          const payload = frame
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n')
          if (!payload) continue
          if (payload === '[DONE]') {
            done = true
            break
          }
          let event
          try {
            event = JSON.parse(payload)
          } catch {
            continue
          }
          if (event?.error) {
            throw new Error(event.error.message || 'CodeBuddy 返回错误')
          }
          if (event?.usage) usage = mergeUsage(usage, event.usage)
          const choice = event?.choices?.[0]
          if (!choice) continue
          const delta = choice.delta || {}
          if (typeof delta.content === 'string' && delta.content.length) {
            if (!textStarted) {
              textStarted = true
              yield { type: 'block-start', index: 0, blockType: 'text' }
            }
            text += delta.content
            yield { type: 'text-delta', index: 0, text: delta.content }
          }
          if (Array.isArray(delta.tool_calls)) calls.push(...delta.tool_calls)
          if (choice.finish_reason) finishReason = choice.finish_reason
        }
      }
    } finally {
      try {
        reader.releaseLock()
      } catch {}
    }

    if (textStarted) {
      finishedText = true
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    }

    let index = finishedText ? 1 : 0
    for (const call of calls) {
      const fn = call?.function || {}
      const id = String(call?.id || `call_codebuddy_${index}`)
      const callName = String(fn.name || '')
      if (!callName) continue
      const args =
        typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {})
      yield { type: 'block-start', index, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index, id, name: callName, argumentsDelta: args }
      yield {
        type: 'block-end',
        index,
        block: { type: 'tool-call', id, name: callName, arguments: args },
      }
      index += 1
    }

    if (!finishedText && !calls.length) {
      throw new Error('CodeBuddy 返回了空响应（既没有文本也没有工具调用）')
    }

    const mapped = usage ? mapUsage(usage) : undefined
    if (mapped) yield { type: 'usage', usage: mapped }

    const kind = calls.length
      ? 'tool-calls'
      : finishReason === 'length'
        ? 'max-tokens'
        : 'stop'
    yield { type: 'finish', reason: { kind } }
  }

  /* ------------------------- messages ---------------------------- */

  async resolveImages(messages, signal) {
    const refs = new Map()
    for (const message of messages || []) {
      for (const block of Array.isArray(message?.content) ? message.content : []) {
        if (block?.type === 'image' && block.attachment?.attachmentId) {
          refs.set(block.attachment.attachmentId, block.attachment)
        }
      }
    }
    if (!refs.size) return new Map()
    const attachments = this.ctx?.get?.('attachments')
    if (!attachments?.readImageRequest) return new Map()
    const out = new Map()
    await Promise.all(
      [...refs].map(async ([id, ref]) => {
        try {
          const target = {
            width: Number(ref.width) || 2048,
            height: Number(ref.height) || 2048,
            maxBytes: this.settings.maxImageBytes,
          }
          const prepared = await attachments.readImageRequest(ref, target, signal)
          const bytes = prepared?.bytes ?? prepared?.data
          if (!bytes || !bytes.byteLength) return
          if (bytes.byteLength > this.settings.maxImageBytes) return
          const mediaType = prepared?.mediaType || ref.mediaType || 'image/png'
          out.set(id, `data:${mediaType};base64,${Buffer.from(bytes).toString('base64')}`)
        } catch {
          // 单张图坏了不该毁掉整轮对话。
        }
      }),
    )
    return out
  }

  toOpenAiMessages(options, images) {
    const out = []
    const system = systemText(options.system, options.messages)
    if (system) out.push({ role: 'system', content: system })

    for (const message of options.messages || []) {
      if (!message || typeof message !== 'object') continue
      const blocks = Array.isArray(message.content)
        ? message.content
        : typeof message.content === 'string'
          ? [{ type: 'text', text: message.content }]
          : []

      if (message.role === 'system' || message.role === 'developer') continue

      if (message.role === 'user') {
        const content = userContent(blocks, images)
        if (content) out.push({ role: 'user', content })
        continue
      }

      if (message.role === 'assistant') {
        let text = ''
        const toolCalls = []
        for (const block of blocks) {
          if (block?.type === 'text' && typeof block.text === 'string') text += block.text
          else if (block?.type === 'tool-call' && block.name) {
            toolCalls.push({
              id: String(block.id || `call_${toolCalls.length}`),
              type: 'function',
              function: {
                name: block.name,
                arguments:
                  typeof block.arguments === 'string'
                    ? block.arguments
                    : JSON.stringify(block.arguments ?? {}),
              },
            })
          }
        }
        if (!text.trim() && !toolCalls.length) continue
        const entry = { role: 'assistant', content: text }
        if (toolCalls.length) entry.tool_calls = toolCalls
        out.push(entry)
        continue
      }

      if (message.role === 'tool') {
        const content = textOf(blocks) || '(工具没有输出)'
        out.push({
          role: 'tool',
          tool_call_id: String(message.toolCallId || 'call_unknown'),
          content,
        })
      }
    }
    return out
  }

  /* --------------------------- bridge ---------------------------- */

  async request(url, init, signal, timeoutMs) {
    const ctrl = timeoutMs ? new AbortController() : undefined
    const timer = ctrl
      ? setTimeout(() => ctrl.abort(new Error('CodeBuddy 桥接响应超时')), timeoutMs)
      : undefined
    const combined = ctrl ? combineSignals([signal, ctrl.signal]) : signal
    const headers = { ...(init.headers || {}) }
    if (this.settings.token) headers.authorization = `Bearer ${this.settings.token}`
    try {
      return await fetch(url, { ...init, headers, signal: combined })
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async ping(timeoutMs = 5_000) {
    try {
      // /v1/status 会让桥接去问一遍 CLI，冷启动要 2s+；/v1/models 是纯内存目录（~30ms），
      // 它同时也是 catalog 的数据源，拿它当健康探针又快又准。
      const res = await this.request(`${this.settings.bridgeUrl}/v1/models`, { method: 'GET' }, undefined, timeoutMs)
      return res.ok
    } catch {
      return false
    }
  }

  async probe() {
    const alive = await this.ping()
    if (!alive) {
      this.ctx.logger?.warn?.(`[dsh-codebuddy] bridge ${this.settings.bridgeUrl} is down`)
      if (this.settings.autoStart) await this.startBridge()
      return { bridge: false, models: 0 }
    }
    this.ctx.logger?.info?.('[dsh-codebuddy] bridge is up')
    try {
      const models = await this.catalog(undefined)
      return { bridge: true, models: models.length }
    } catch (error) {
      return { bridge: true, models: null, error: String(error?.message || error) }
    }
  }

  async startBridge() {
    if (!this.settings.autoStart) return false
    if (this.starting) return this.starting
    const script = this.settings.bridgeScript
    if (!script || !existsSync(script)) return false
    const python = pickPython(this.settings)
    if (!python) return false

    const run = (async () => {
      try {
        const env = { ...process.env }
        const nodeDir = pickNodeDir(this.settings)
        if (nodeDir) {
          const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH') || 'PATH'
          const sep = process.platform === 'win32' ? ';' : ':'
          env[key] = `${nodeDir}${sep}${env[key] || ''}`
        }
        const child = spawn(python, [script, '--quiet'], {
          cwd: dirname(script),
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env,
        })
        child.unref()
      } catch {
        return false
      }
      for (let i = 0; i < 60; i += 1) {
        await sleep(500)
        if (await this.ping()) return true
      }
      return false
    })()
    this.starting = run
    try {
      return await run
    } finally {
      if (this.starting === run) this.starting = null
    }
  }
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

export function resolveSettings(config) {
  const input = config && typeof config === 'object' ? config : {}
  const settings = { ...DEFAULTS }
  for (const key of Object.keys(DEFAULTS)) {
    const value = input[key]
    if (value === undefined || value === null) continue
    settings[key] = value
  }
  settings.bridgeUrl = String(settings.bridgeUrl || DEFAULTS.bridgeUrl).replace(/\/+$/, '')
  settings.token =
    String(settings.token || '') || process.env.CODEBUDDY_BRIDGE_TOKEN || ''
  settings.bridgeScript =
    String(settings.bridgeScript || '') || process.env.CODEBUDDY_BRIDGE_SCRIPT || ''
  settings.pythonPath = String(settings.pythonPath || '')
  settings.modelIds = Array.isArray(settings.modelIds) ? settings.modelIds : []
  settings.exclude = Array.isArray(settings.exclude) ? settings.exclude : []
  settings.pin = Array.isArray(settings.pin) ? settings.pin : []
  settings.maxRate =
    settings.maxRate === null || settings.maxRate === undefined
      ? null
      : Number(settings.maxRate)
  if (!Number.isFinite(settings.maxRate)) settings.maxRate = null
  return settings
}

function pickPython(settings) {
  const candidates = [
    settings.pythonPath,
    process.env.CODEBUDDY_PYTHON,
    join(homedir(), '.workbuddy', 'binaries', 'python', 'envs', 'default', 'Scripts', 'pythonw.exe'),
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return process.platform === 'win32' ? 'pythonw' : 'python3'
}

/**
 * 桥接自己会去 `~/.workbuddy/binaries/node/versions/<version>/node.exe` 找 node，
 * 但那个版本号是写死的——WorkBuddy 一升级就找不到，桥接起得来、CLI 起不来。
 * 这里把可用 node 的目录塞进 PATH，让桥接的 "node" 兜底命中。
 */
function pickNodeDir(settings) {
  const exe = process.platform === 'win32' ? 'node.exe' : 'node'
  const candidates = []
  if (settings.nodePath) candidates.push(settings.nodePath)
  if (process.env.CODEBUDDY_NODE) candidates.push(process.env.CODEBUDDY_NODE)
  const home = homedir()
  const versionsDir = join(home, '.workbuddy', 'binaries', 'node', 'versions')
  try {
    const dirs = readdirSync(versionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(versionsDir, entry.name))
      .sort()
      .reverse()
    candidates.push(...dirs)
  } catch {
    // 没装 WorkBuddy 的 node，走下面的兜底。
  }
  candidates.push(
    join(home, '.workbuddy', 'binaries', 'node', 'current'),
    join(home, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin'),
  )
  for (const candidate of candidates) {
    if (!candidate) continue
    const file = candidate.endsWith(exe) || candidate.endsWith('.exe') ? candidate : join(candidate, exe)
    if (existsSync(file)) return dirname(file)
  }
  return ''
}

function rateOf(entry) {
  if (entry?.free === true) return 0
  const raw = entry?.credit_rate ?? entry?.credits
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string') {
    const match = raw.match(/(\d+(?:\.\d+)?)/)
    if (match) return Number(match[1])
  }
  return null
}

function formatRate(rate) {
  return Number.isInteger(rate) ? String(rate) : String(Number(rate.toFixed(4)))
}

function displayName(entry) {
  const base = String(entry?.name || entry?.id || '').trim() || entry.id
  const rate = rateOf(entry)
  if (entry?.free === true || rate === 0) return `${base} · 免费`
  if (rate === null) return base
  return `${base} · x${formatRate(rate)}`
}

function describe(entry) {
  const parts = []
  const rate = rateOf(entry)
  if (entry?.free === true || rate === 0) parts.push('限时免费（不扣积分）')
  else if (rate !== null) parts.push(`约 ${formatRate(rate)} 积分/次`)
  if (Number(entry?.context_length)) parts.push(`上下文 ${Math.round(entry.context_length / 1000)}k`)
  if (entry?.supports_images === false) parts.push('无图片理解')
  parts.push('CodeBuddy CLI 桥接')
  return parts.join(' · ')
}

function toOpenAiTools(tools) {
  if (!Array.isArray(tools)) return []
  return tools
    .filter((tool) => tool && !tool.deferLoading && tool.name)
    .map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description || '',
        parameters: tool.parameters || { type: 'object', properties: {} },
      },
    }))
}

function textOf(blocks) {
  let out = ''
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') out += block.text
  }
  return out
}

function systemText(system, messages) {
  if (typeof system === 'string' && system.trim()) return system
  if (Array.isArray(system)) {
    const joined = system
      .map((part) => (typeof part === 'string' ? part : part?.type === 'text' ? part.text : ''))
      .join('\n')
    if (joined.trim()) return joined
  }
  for (const message of messages || []) {
    if (message?.role !== 'system') break
    const text = Array.isArray(message.content)
      ? textOf(message.content)
      : typeof message.content === 'string'
        ? message.content
        : ''
    if (text.trim()) return text
  }
  return ''
}

function userContent(blocks, images) {
  const parts = []
  let hasImage = false
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text) {
      parts.push({ type: 'text', text: block.text })
    } else if (block?.type === 'image' && block.attachment?.attachmentId) {
      const url = images.get(block.attachment.attachmentId)
      if (url) {
        hasImage = true
        parts.push({ type: 'image_url', image_url: { url } })
      } else {
        parts.push({ type: 'text', text: '[图片未能读取，已省略]' })
      }
    }
  }
  if (!parts.length) return ''
  const text = parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
  if (!hasImage) return text
  return parts
}

function mergeUsage(previous, next) {
  const merged = { ...(previous || {}) }
  for (const [key, value] of Object.entries(next || {})) {
    if (typeof value === 'number' && value > 0) merged[key] = value
    else if (merged[key] === undefined) merged[key] = value
  }
  return merged
}

function mapUsage(usage) {
  const input = Number(usage.prompt_tokens) || 0
  const output = Number(usage.completion_tokens) || 0
  const total = Number(usage.total_tokens) || input + output
  if (!input && !output && !total) return undefined
  const mapped = { inputTokens: input, outputTokens: output, totalTokens: total }
  const cached = Number(usage.cache_read_input_tokens) || 0
  if (cached > 0) mapped.cacheReadTokens = cached
  return mapped
}

function combineSignals(signals) {
  const list = signals.filter(Boolean)
  if (!list.length) return undefined
  if (list.length === 1) return list[0]
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(list)
  const controller = new AbortController()
  for (const signal of list) {
    if (signal.aborted) {
      controller.abort(signal.reason)
      break
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true })
  }
  return controller.signal
}

async function bridgeHttpError(res) {
  let message = ''
  let code = ''
  try {
    const body = await res.json()
    message = body?.error?.message || ''
    code = body?.error?.code || ''
  } catch {
    // 非 JSON 错误体，用状态码兜底。
  }
  const error = new Error(message || `CodeBuddy 桥接返回 HTTP ${res.status}`)
  error.status = res.status
  error.code =
    res.status === 503
      ? 'SERVER_BUSY'
      : /model/i.test(`${code} ${message}`)
        ? 'UNKNOWN_MODEL'
        : 'UPSTREAM_ERROR'
  return error
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
