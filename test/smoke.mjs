/**
 * Standalone smoke test — 不启动 DSH，直接驱动适配器打真实桥接。
 *
 *   node test/smoke.mjs list     # 拉模型清单并打印插件会暴露的条目
 *   node test/smoke.mjs text     # 一轮纯文本补全，打印 StreamChunk
 *   node test/smoke.mjs tools    # 一轮带工具的补全，验证 tool-call 块
 */
import { CodeBuddyAdapter, resolveSettings } from '../index.js'

const mode = process.argv[2] || 'list'
const bridgeUrl = process.env.CODEBUDDY_BRIDGE_URL || 'http://127.0.0.1:18900'
const model = process.env.CODEBUDDY_MODEL || 'glm-5.3-flash'

const settings = resolveSettings({
  bridgeUrl,
  autoStart: process.env.CODEBUDDY_AUTOSTART === '1',
  bridgeScript: process.env.CODEBUDDY_BRIDGE_SCRIPT || '',
})

const ctx = {
  logger: {
    info: (...args) => console.log('[info]', ...args),
    warn: (...args) => console.warn('[warn]', ...args),
  },
  get: () => undefined,
}

const adapter = new CodeBuddyAdapter(settings, ctx)

async function main() {
  console.log(`bridge: ${bridgeUrl}`)
  console.log(`alive:  ${await adapter.ping()}`)

  const models = await adapter.listModels(settings.provider)
  console.log(`\nmodels (${models.length}):`)
  for (const entry of models) {
    const resolved = await adapter.resolveModel(settings.provider, entry.id)
    console.log(
      `  ${entry.id.padEnd(28)} ${entry.name.padEnd(34)} ctx=${resolved.context.contextWindow} max=${resolved.defaultMaxTokens}`,
    )
  }

  if (mode === 'list') return

  const tools =
    mode === 'tools'
      ? [
          {
            name: 'echo_tool',
            description: '回显一段文字，用于验证工具调用链路',
            parameters: {
              type: 'object',
              properties: { text: { type: 'string', description: '要回显的文字' } },
              required: ['text'],
            },
          },
        ]
      : []

  const prepared = await adapter.prepareCall(settings.provider, model, undefined)
  console.log(`\nmodel: ${prepared.model.id} (${prepared.model.name})`)

  const messages = [
    { id: 'm1', role: 'system', content: [{ type: 'text', text: '你是一个简洁的助手，中文回答。' }] },
    {
      id: 'm2',
      role: 'user',
      content: [
        {
          type: 'text',
          text:
            mode === 'tools'
              ? '请调用 echo_tool 工具，参数 text 设为 "ok"，不要解释，直接调用。'
              : '只回答两个字：收到。',
        },
      ],
    },
  ]

  const stream = prepared.stream({
    provider: settings.provider,
    model: prepared.model.id,
    messages,
    system: '你是一个简洁的助手，中文回答。',
    tools,
    maxTokens: 256,
    signal: AbortSignal.timeout(180_000),
  })

  const started = Date.now()
  let text = ''
  const calls = []
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') calls.push(chunk.block)
    console.log(JSON.stringify(chunk).slice(0, 400))
  }

  console.log(`\nelapsed: ${Date.now() - started}ms`)
  console.log(`text: ${JSON.stringify(text)}`)
  console.log(`tool-calls: ${JSON.stringify(calls)}`)
}

main().catch((error) => {
  console.error('\nFAILED:', error?.stack || error)
  process.exitCode = 1
})
