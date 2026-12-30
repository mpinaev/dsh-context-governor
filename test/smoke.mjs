#!/usr/bin/env node
/**
 * Smoke test for dsh-context-governor (host half).
 *
 * Runs the plugin against a stub harness — no server, no network, no model
 * calls — and pins the numbers users actually see: per-session compaction
 * threshold, cache buckets, step cost and the balance provider gate.
 *
 * Run with: node test/smoke.mjs   (or: npm test)
 */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/* The DeepSeek balance must not be attempted for real: without a credentials
   service the plugin falls back to the environment, so clear it here. */
delete process.env.DEEPSEEK_API_KEY

const root = new URL('..', import.meta.url)
const RATES = { freshRate: 0.15, cacheReadRate: 0.003, cacheWriteRate: 0.15, outputRate: 0.6, peakMultiplier: 2 }
/* Никакой сети и никакого чужого кэша: тесты должны быть детерминированными. */
const OFFLINE = { holidayFetch: false, holidayCacheDir: mkdtempSync(join(tmpdir(), 'ctx-gov-')) }

let passed = 0
let failed = 0

function ok(name, condition, detail) {
  if (condition) {
    passed += 1
    console.log('  ok   ' + name)
  } else {
    failed += 1
    console.log('  FAIL ' + name + (detail === undefined ? '' : '  → ' + detail))
  }
}

function eq(name, actual, expected) {
  ok(name, actual === expected, 'получено ' + JSON.stringify(actual) + ', ожидалось ' + JSON.stringify(expected))
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/** Словари интерфейса не экспортируются из клиентского бандла, поэтому вытаскиваем
    литерал MESSAGES из исходника. Пропущенный в языке ключ даёт «undefined» прямо
    в панели — так и вылез balanceUnknown, который был только в ru. */
function clientMessages(source) {
  const marker = source.match(/MESSAGES\s*=\s*\{/)
  if (!marker) throw new Error('MESSAGES not found in the client bundle')
  const start = marker.index + marker[0].length - 1
  let depth = 0
  let end = -1
  for (let i = start; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1
    else if (source[i] === '}') {
      depth -= 1
      if (depth === 0) { end = i; break }
    }
  }
  if (end === -1) throw new Error('MESSAGES literal is not balanced')
  return eval('(' + source.slice(start, end + 1) + ')')
}

/** Ключи, которых нет в `to` (рекурсивно по вложенным словарям, массивы не трогаем). */
function missingKeys(from, to, prefix) {
  const out = []
  for (const key of Object.keys(from)) {
    if (!(key in to)) { out.push(prefix + key); continue }
    const a = from[key]
    const b = to[key]
    if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a)) {
      out.push(...missingKeys(a, b, prefix + key + '.'))
    }
  }
  return out
}

/** Собрать весь видимый текст из дерева элементов createElement. */
function flattenText(node, out) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) {
    for (const item of node) flattenText(item, out)
    return out
  }
  if (typeof node === 'object') {
    if (node.props && typeof node.props.title === 'string') out.push(node.props.title)
    for (const child of node.children || []) flattenText(child, out)
  }
  return out
}

const SLOT_IDS = {
  header: 'context-governor',
  composer: 'context-governor-composer',
  sidebar: 'context-governor-sidebar',
}

/** Поднять клиентский бандл с заглушкой React и отрисовать один слот бейджа:
    проверяется то, что реально попадает в интерфейс, а не исходник.
    options.slot — header/composer/sidebar, options.place — сохранённое место
    бейджа в localStorage, options.wide — ширина сайдбара (false = рейка). */
function clientTree(source, payload, lang, options = {}) {
  let factory
  let queue = []
  const stored = {}
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
    useState: (initial) => [queue.length > 0 ? queue.shift() : (typeof initial === 'function' ? initial() : initial), () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
  }
  const previous = globalThis.window
  globalThis.window = {
    __DSH_BOOT__: options.boot,
    __ModuleLoader__: { load: ({ factory: captured }) => { factory = captured } },
    localStorage: {
      getItem: (key) => key === 'dsh-context-governor.place' ? (options.place === undefined ? null : options.place) : null,
      setItem: (key, value) => { stored[key] = value },
    },
  }
  try {
    new Function('fetch', source)(options.fetch) // eslint-disable-line no-new-func
    const mod = factory((name) => {
      if (name === 'react') return react
      throw new Error('client render: unexpected require ' + name)
    })
    const registered = []
    const slots = { inject: (name, callback) => callback(), register: (spec, component) => { registered.push({ spec, component }); return () => {} } }
    mod.apply({
      slots,
      inject: (deps, callback) => {
        if (deps.includes('accountUi')) {
          if (options.accountUi) callback({
            accountUi: options.accountUi,
            effect(fn) {
              const dispose = fn()
              if (options.unloadAccountUi) dispose()
            },
          })
        } else callback({ slots, remote: { commands: { execute() {} } } })
      },
    })
    queue = [lang, payload, true]
    const entry = registered.find((item) => item.spec.id === SLOT_IDS[options.slot || 'header'])
    let node = entry ? entry.component({ sessionId: options.sessionId || 'sess', wide: options.wide !== false }) : null
    /* Слот отдаёт обёртку вида h(Governor, props); разворачиваем один уровень. */
    if (node && typeof node.type === 'function') node = node.type(node.props)
    if (options.fetch) findButton(node, '⟳').props.onClick({ stopPropagation() {} })
    /* Клики делаются до восстановления window: setPlace пишет в localStorage. */
    for (let i = 0; i < (options.clicks || 0); i += 1) {
      const button = findButton(node, '⇄')
      if (button) button.props.onClick({ stopPropagation() {} })
    }
    return { node, stored, registered }
  } finally {
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
  }
}

/** Текст, который слот реально показывает (для старых проверок панели). */
function clientRender(source, payload, lang, options) {
  return flattenText(clientTree(source, payload, lang, options).node, []).join(' | ')
}

/** Первая кнопка в дереве (или первая, в чьём тексте есть marker). */
function findButton(node, marker) {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findButton(item, marker)
      if (found) return found
    }
    return null
  }
  if (node.type === 'button') {
    const text = flattenText(node.children, []).join('')
    if (marker === undefined || text.includes(marker)) return node
  }
  for (const child of node.children || []) {
    const found = findButton(child, marker)
    if (found) return found
  }
  return null
}

/** Поднять клиентский бандл с записью слотов и перехватом setState: так
    проверяется настоящий клик по кнопке, а не наличие строки в исходнике. */
function clientHarness(source, remote, lang) {
  let factory
  const queue = [lang]
  const updates = []
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
    useState: (initial) => {
      const value = queue.length > 0 ? queue.shift() : (typeof initial === 'function' ? initial() : initial)
      return [value, (next) => { updates.push(next) }]
    },
    useEffect: () => {},
    useCallback: (fn) => fn,
  }
  const previous = globalThis.window
  globalThis.window = {
    __ModuleLoader__: { load: ({ factory: captured }) => { factory = captured } },
    localStorage: { getItem: () => null, setItem() {} },
  }
  try {
    new Function(source)() // eslint-disable-line no-new-func
    const mod = factory((name) => {
      if (name === 'react') return react
      throw new Error('client harness: unexpected require ' + name)
    })
    const registered = []
    const slots = {
      inject: (name, callback) => callback(),
      register: (spec, component) => { registered.push({ spec, component }); return () => {} },
    }
    /* Верхний ctx намеренно НЕ отдаёт remote: настоящий сервис приходит только
       через inject, и тест должен ловить попытку читать его напрямую. */
    const ctx = {
      slots,
      inject: (deps, callback) => callback({
        slots,
        remote: remote || undefined,
        get: (name) => name === 'remote.commands' ? (remote ? remote.commands : undefined) : name === 'remote' ? remote : undefined,
      }),
    }
    mod.apply(ctx)
    return { registered, updates, ctx }
  } finally {
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
  }
}

/** Клик по compact без живых таймеров: браузерный setTimeout подменяется
    записью, промисы докручиваются вручную. */
async function clickCompact(source, remote, lang) {
  const harness = clientHarness(source, remote, lang)
  const entry = harness.registered.find((r) => r.spec.id === 'context-governor-compact')
  /* Слот отдаёт обёртку вида h(CompactButton, props); разворачиваем один уровень. */
  const rendered = entry ? entry.component({ sessionId: 'sess-compact' }) : null
  const button = rendered && typeof rendered.type === 'function' ? rendered.type(rendered.props) : rendered
  const realSetTimeout = globalThis.setTimeout
  const scheduled = []
  globalThis.setTimeout = (fn, ms) => { scheduled.push(ms); return scheduled.length }
  try {
    if (button) button.props.onClick()
    for (let i = 0; i < 4; i += 1) await Promise.resolve()
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
  return { harness, entry, button, scheduled }
}

/** Ответ /api/status: значения по умолчанию — не-DeepSeek провайдер без ставок. */
function statusPayload(overrides = {}) {
  const payload = {
    ok: true,
    config: { base: 100000, compactThreshold: 126272, windowTokens: 200000, reservedTokens: 8192, route: 'cline/x', windowSource: 'catalog', provider: 'cline', priced: false },
    current: { session: 's', prompt: 1050, fresh: 100, cacheRead: 900, cacheWrite: 50, output: 20, freshDelta: 100, cacheHitPct: 86, cacheHitText: '86', relative: null, costUsd: null, band: 0, ts: 1 },
    children: [],
    childrenPromptSum: 0,
    season: null,
    rates: null,
    warnings: [],
    balance: { ok: false, state: 'other-provider', provider: 'cline' },
  }
  for (const key of Object.keys(overrides)) payload[key] = overrides[key]
  return payload
}

/** Minimal Cordis-like context. Options switch off optional services so both
    data paths (projections and the llm/stream fallback) can be exercised. */
function makeHarness(options = {}) {
  const hooks = {}
  const registered = []
  const state = { usage: {}, pressure: {}, onChange: null }
  const services = {
    sessions: { list: () => [] },
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) },
  }
  if (options.projections !== false) {
    services.sessionProjections = {
      onChanged(cb) {
        state.onChange = cb
        return () => { state.onChange = null }
      },
      stateOf(session, key) {
        const id = session.header.id
        if (key === 'tokenUsage') return state.usage[id]
        if (key === 'contextPressure') return state.pressure[id]
        return undefined
      },
    }
  }
  if (options.llm !== false) {
    services.llm = { resolveModelInfo: async () => ({ context: { contextWindow: 1000000 }, defaultMaxTokens: 256000 }) }
  }
  if (options.schedule !== undefined) services.schedule = options.schedule
  const ctx = {
    on(name, fn) { (hooks[name] = hooks[name] || []).push(fn) },
    get(name) { return services[name] },
    logger() { return { info() {} } },
    webServer: { register(entry) { registered.push(entry) } },
    effect(fn) { try { return fn() } catch (error) { return undefined } },
  }
  services.webServer = ctx.webServer
  return { ctx, hooks, registered, state, services }
}

/** Drive one session the way the live runtime does: request header (reserve),
    context pressure (window) and a settled token-usage sample. */
function feedSession(harness, session, spec) {
  const onEvent = (harness.hooks['session/event'] || [])[0]
  onEvent(session, {
    type: 'request/header',
    data: { header: { config: { provider: spec.provider, model: spec.model, maxTokens: spec.maxTokens } } },
  })
  if (spec.window) {
    harness.state.pressure[session.header.id] = { contextWindow: spec.window, pressureTokens: spec.pressureTokens || 0 }
  }
  harness.state.usage[session.header.id] = {
    /* Проекция отдаёт и итоги сессии, и последний шаг. Итоги — для cache-hit. */
    totals: spec.totals || spec.buckets,
    last: { buckets: spec.buckets },
  }
  harness.state.onChange(session, 'tokenUsage', {}, 1)
}

async function handoffOf(harness, sessionId, lang) {
  const handler = harness.registered[0].handler
  const query = 'sessionId=' + encodeURIComponent(sessionId) + '&lang=' + lang
  let body = ''
  await handler({ url: '/context-governor/api/handoff?' + query, headers: { 'x-dsh-context-governor': '1' }, method: 'GET' },
    { setHeader() {}, end(text) { body = text } })
  for (let i = 0; i < 50 && !body; i += 1) await tick()
  return body ? (JSON.parse(body).text || '') : ''
}

async function statusOf(harness, sessionId, requestUrl) {
  const handler = harness.registered[0].handler
  const query = 'ver=test&tz=10800&lang=ru' + (sessionId ? '&sessionId=' + sessionId : '')
  let body = ''
  await handler({ url: requestUrl || '/context-governor/api/status?' + query, headers: { 'x-dsh-context-governor': '1' }, method: 'GET' },
    { setHeader() {}, end(text) { body = text } })
  for (let i = 0; i < 50 && !body; i += 1) await tick()
  return body ? JSON.parse(body) : null
}

/** POST /api/handoff/take: тело отдаём так же, как node:http — событиями. */
async function takeHandoffOf(harness, from, to, method) {
  const handler = harness.registered[0].handler
  const req = new EventEmitter()
  req.url = '/context-governor/api/handoff/take'
  req.method = method || 'POST'
  req.headers = { 'x-dsh-context-governor': '1' }
  let body = ''
  await handler(req, { setHeader() {}, end(text) { body = text } })
  if (req.method === 'POST') {
    req.emit('data', Buffer.from(JSON.stringify({ from, to })))
    req.emit('end')
  }
  for (let i = 0; i < 50 && !body; i += 1) await tick()
  return body ? JSON.parse(body) : null
}

/** Сервис расписания-заглушка: каталог задач и запись правок. */
function fakeSchedule(tasks, refusing) {
  const edits = []
  return {
    edits,
    catalog: async () => tasks,
    edit: async (request) => {
      edits.push(request)
      if (refusing && refusing.includes(request.id)) return { id: request.id, code: 'schedule_not_found' }
      return { id: request.id, target: { kind: 'session', sessionId: request.patch.target.sessionId }, status: 'active' }
    },
  }
}

async function main() {
  const mod = await import(new URL('index.js', root))
  const clientSource = readFileSync(new URL('client.js', root), 'utf8')
  const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))

  console.log('manifest')
  eq('name', mod.name, 'dsh-context-governor')
  eq('version', manifest.version, '0.4.10')
  eq('not private', manifest.private, undefined)
  eq('bundle patch declared', manifest.dsh.bundle.patch, './cordis.patch.yml')
  /* DSH 0.2.1 prefers engines.dsh and ignores the peers once it is present, so
     the declared range lives there; the peers stay for package managers and
     older hosts that only read them. */
  eq('version gate range', manifest.engines.dsh, '^0.1.7-rc.2 || ^0.2.0-rc.1 || ^0.3.0-rc.1 || ^0.4.0-rc.1')
  ok('peer ranges stay declared', typeof manifest.peerDependencies['@deepseek-ai/dsh-session-projection'] === 'string')
  ok('core services injected', ['webServer', 'sessions', 'llm', 'agentDefaultModel', 'sessionQuery'].every((s) => mod.inject.includes(s)))

  console.log('projection path')
  const h = makeHarness()
  mod.apply(h.ctx, Object.assign({}, RATES, OFFLINE, { balanceEnabled: true, useAccountBalance: true }))

  const cline = { header: { id: 'sess-cline' } }
  feedSession(h, cline, {
    provider: 'cline',
    model: 'inclusionai/ling-3.0-flash-sante:free',
    maxTokens: 8192,
    window: 200000,
    buckets: { uncachedInputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 50, outputTokens: 20 },
  })
  const deepseek = { header: { id: 'sess-deepseek' } }
  feedSession(h, deepseek, {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    maxTokens: 256000,
    window: 1000000,
    buckets: { uncachedInputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 0, outputTokens: 5 },
  })
  await tick()

  const c = await statusOf(h, 'sess-cline')
  eq('cline window', c.config.windowTokens, 200000)
  eq('cline reserve', c.config.reservedTokens, 8192)
  eq('cline threshold', c.config.compactThreshold, 126272)
  eq('cline route', c.config.route, 'cline/inclusionai/ling-3.0-flash-sante:free')
  eq('cline provider', c.config.provider, 'cline')
  /* Источник окна — код для клиента, не готовый русский текст: иначе значение
     не переводится в en и zh. */
  eq('window source is a code', c.config.windowSource, 'catalog')
  eq('buckets are split', c.current.cacheRead + '/' + c.current.cacheWrite, '900/50')
  eq('prompt', c.current.prompt, 1050)
  eq('cache-hit counts reads only', c.current.cacheHitPct, 86)
  eq('cache-hit text for a plain ratio', c.current.cacheHitText, '86')
  /* DSH не отдаёт токен-цены ни моделям, ни провайдерам: для Cline плагин не
     выдумывает deepseek-тариф и не показывает ни цену, ни сезон DeepSeek. */
  eq('cline price is unknown to plugin', c.current.costUsd, null)
  eq('cline relative is unknown', c.current.relative, null)
  eq('no DeepSeek tariff on cline', c.season, null)
  eq('cline rates hidden', c.rates, null)
  eq('cline has no known rates', c.config.priced, false)
  eq('balance hidden off DeepSeek', c.balance.state, 'other-provider')
  eq('balance names the provider', c.balance.provider, 'cline')
  ok('response carries no dead fields',
    c.current.cached === undefined && c.config.bands === undefined && c.config.routes === undefined)

  const d = await statusOf(h, 'sess-deepseek')
  eq('deepseek threshold', d.config.compactThreshold, 678464)
  ok('deepseek balance is attempted', d.balance.state === 'no-credential', JSON.stringify(d.balance))
  eq('deepseek rates are known to the client', d.config.priced, true)
  ok('deepseek keeps the seasonal tariff', d.season !== null && typeof d.season.peak === 'boolean', JSON.stringify(d.season))
  /* Календаря нет (сеть выключена) — клиент должен знать, что тариф приблизительный. */
  eq('missing holiday calendar is reported', d.season.holidayKnown, false)

  /* Регрессия: аккаунт harness приходит провайдером `deepseek-account`. Это тот
     же DeepSeek, поэтому ставки, цена шага и сезон должны считаться — точное
     сравнение с `deepseek` их теряло. */
  const accountSession = { header: { id: 'sess-account' } }
  feedSession(h, accountSession, {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    maxTokens: 256000,
    window: 1000000,
    buckets: { uncachedInputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 50, outputTokens: 20 },
  })
  await tick()

  const a = await statusOf(h, 'sess-account')
  eq('harness account route', a.config.route, 'deepseek-account/deepseek-flash')
  eq('harness account provider is priced', a.config.priced, true)
  ok('harness account step cost is positive', typeof a.current.costUsd === 'number' && a.current.costUsd > 0, JSON.stringify(a.current))
  ok('harness account relative is a number', typeof a.current.relative === 'number', JSON.stringify(a.current))
  ok('harness account rates are known', a.rates !== null && typeof a.rates === 'object', JSON.stringify(a.rates))
  ok('harness account keeps the seasonal tariff', a.season !== null && typeof a.season.peak === 'boolean', JSON.stringify(a.season))

  console.log('balance: account wallets and extra currencies')
  function refreshUrl(boot, accountUi, unloadAccountUi = false) {
    let requestUrl
    clientTree(clientSource, statusPayload(), 'en', {
      boot, accountUi, unloadAccountUi, sessionId: 'sess-account',
      fetch: async (url) => {
        requestUrl = url
        return { ok: false }
      },
    })
    return requestUrl
  }
  const versionOf = (url) => new URL(url, 'https://example.invalid').searchParams.get('ver')
  const accountUi = { clientMetadata: () => ({ version: 'desktop-build' }) }
  const desktopUrl = refreshUrl({}, accountUi)
  eq('Desktop refresh uses the account UI build', versionOf(desktopUrl), 'desktop-build')
  eq('boot version takes precedence', versionOf(refreshUrl({ version: 'web-build' }, accountUi)), 'web-build')
  eq('no account UI or boot version', versionOf(refreshUrl()), '')
  eq('unloaded account UI is not reused', versionOf(refreshUrl({}, accountUi, true)), '')
  eq('missing client build is nonfatal', versionOf(refreshUrl({}, { clientMetadata() { throw new Error('no build') } })), '')
  /* Платформа отдаёт пополнения (value) и подарки (bonusWallets) раздельно:
     баланс — их сумма, иначе выходит «$19.26, подарок $29.53». Юани лежат
     рядом с долларами и не складываются — они уходят в others. */
  const hBal = makeHarness()
  hBal.services.deepseekAccount = {
    getState: async () => ({ status: 'credential-stored' }),
    getBalance: async () => ({
      status: 'ready',
      value: [{ currency: 'USD', balance: '19.255853413' }],
      bonusWallets: [
        { currency: 'USD', balance: '29.532628866' },
        { currency: 'CNY', balance: '1.45133752' },
      ],
    }),
  }
  mod.apply(hBal.ctx, Object.assign({}, RATES, OFFLINE, { balanceEnabled: true, useAccountBalance: true }))
  feedSession(hBal, { header: { id: 'sess-balance' } }, {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    maxTokens: 256000,
    window: 1000000,
    buckets: { uncachedInputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 0, outputTokens: 5 },
  })
  h.services.deepseekAccount = hBal.services.deepseekAccount
  eq('Desktop refresh reaches account balance', (await statusOf(h, 'sess-account', desktopUrl)).balance.source, 'account')
  const account = (await statusOf(hBal, 'sess-balance')).balance
  eq('account balance source', account.source, 'account')
  eq('account balance sums topped-up and granted', account.total, 48.79)
  eq('account balance keeps granted apart', account.granted, 29.53)
  eq('account balance keeps topped-up apart', account.toppedUp, 19.26)
  eq('account balance keeps the other currency', JSON.stringify(account.others),
    JSON.stringify([{ currency: 'CNY', total: 1.45, granted: 1.45, toppedUp: 0 }]))

  /* Тот же случай на пути API-ключа: /user/balance отдаёт несколько
     balance_infos, второй валютой — юани. */
  const hKey = makeHarness()
  mod.apply(hKey.ctx, Object.assign({}, RATES, OFFLINE, { balanceEnabled: true, useAccountBalance: true }))
  feedSession(hKey, { header: { id: 'sess-key' } }, {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    maxTokens: 256000,
    window: 1000000,
    buckets: { uncachedInputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 0, outputTokens: 5 },
  })
  const realFetch = globalThis.fetch
  process.env.DEEPSEEK_API_KEY = 'sk-test'
  globalThis.fetch = async () => ({
    ok: true,
    text: async () => JSON.stringify({
      is_available: true,
      balance_infos: [
        { currency: 'USD', total_balance: '48.78', granted_balance: '29.53', topped_up_balance: '19.25' },
        { currency: 'CNY', total_balance: '1.64', granted_balance: '1.64', topped_up_balance: '0.00' },
      ],
    }),
  })
  try {
    const keyed = (await statusOf(hKey, 'sess-key')).balance
    eq('api-key balance total', keyed.total, 48.78)
    eq('api-key balance keeps the other currency', JSON.stringify(keyed.others),
      JSON.stringify([{ currency: 'CNY', total: 1.64, granted: 1.64, toppedUp: 0 }]))
  } finally {
    globalThis.fetch = realFetch
    delete process.env.DEEPSEEK_API_KEY
  }

  console.log('handoff: automation tasks follow the summary')
  const movableTasks = [
    { id: 't-active', status: 'active', target: { kind: 'session', sessionId: 'sess-old' } },
    { id: 't-paused', status: 'paused', target: { kind: 'session', sessionId: 'sess-old' } },
    { id: 't-ended', status: 'ended', target: { kind: 'session', sessionId: 'sess-old' } },
    { id: 't-other', status: 'active', target: { kind: 'session', sessionId: 'sess-other' } },
    { id: 't-new', status: 'active', target: { kind: 'new', create: {} } },
  ]
  const autoSchedule = fakeSchedule(movableTasks)
  const hAuto = makeHarness({ schedule: autoSchedule })
  mod.apply(hAuto.ctx, Object.assign({}, RATES, OFFLINE))
  const taken = await takeHandoffOf(hAuto, 'sess-old', 'sess-new')
  ok('the transfer answers ok', taken && taken.ok === true, JSON.stringify(taken))
  eq('active and paused tasks move', taken && taken.moved, 2)
  eq('ended tasks stay history', autoSchedule.edits.some((edit) => edit.id === 't-ended'), false)
  eq('another session\'s task is untouched',
    autoSchedule.edits.some((edit) => edit.id === 't-other' || edit.id === 't-new'), false)
  ok('every moved task points at the new session',
    autoSchedule.edits.length === 2 && autoSchedule.edits.every((edit) => edit.action === 'update' &&
      edit.patch.target.kind === 'session' && edit.patch.target.sessionId === 'sess-new'),
    JSON.stringify(autoSchedule.edits))

  const halfSchedule = fakeSchedule(movableTasks, ['t-paused'])
  const hHalf = makeHarness({ schedule: halfSchedule })
  mod.apply(hHalf.ctx, Object.assign({}, RATES, OFFLINE))
  const half = await takeHandoffOf(hHalf, 'sess-old', 'sess-new')
  eq('a refused task is reported, not hidden', half && half.failed, 1)
  eq('the rest still move', half && half.moved, 1)

  const hNoSchedule = makeHarness()
  mod.apply(hNoSchedule.ctx, Object.assign({}, RATES, OFFLINE))
  const noSchedule = await takeHandoffOf(hNoSchedule, 'sess-old', 'sess-new')
  ok('a host without schedules still accepts the handoff',
    noSchedule && noSchedule.ok === true && noSchedule.moved === 0 && noSchedule.unavailable === true,
    JSON.stringify(noSchedule))

  const wrongMethod = await takeHandoffOf(hAuto, 'sess-old', 'sess-new', 'GET')
  eq('the transfer route requires POST', wrongMethod && wrongMethod.error, 'POST required')
  const sameSession = await takeHandoffOf(hAuto, 'sess-old', 'sess-old')
  eq('the transfer route needs two different sessions', sameSession && sameSession.ok, false)

  console.log('handoff: the whole session, not just the last change')
  const userEvent = (text) => ({ type: 'user/message', data: { content: [{ type: 'text', text }] } })
  const assistantEvent = (text) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
  const history = [
    userEvent('починить баланс плагина'),
    assistantEvent('нашёл причину: платформа отдаёт подарок отдельным списком'),
    userEvent('выпусти 0.3.2 во все места'),
    assistantEvent('сделал коммит, тег и публикацию'),
    userEvent('улучши функцию handoff'),
    assistantEvent('текущее состояние: собираю ход сессии целиком'),
  ]
  const hHand = makeHarness()
  hHand.services.sessionQuery = {
    readSurface: async () => ({ session: { cwd: '/tmp' }, events: history }),
    filterEvents: async () => [],
  }
  mod.apply(hHand.ctx, Object.assign({}, RATES, OFFLINE, { balanceEnabled: false }))
  const handoffRu = await handoffOf(hHand, 'sess-handoff', 'ru')
  ok('handoff names the first task, not the last', handoffRu.includes('Задача: починить баланс плагина'), handoffRu)
  ok('handoff walks the middle of the session',
    handoffRu.includes('выпусти 0.3.2 во все места') && handoffRu.includes('сделал коммит'), handoffRu)
  ok('handoff numbers the arc', handoffRu.includes('1. ') && handoffRu.includes('2. ') && handoffRu.includes('3. '), handoffRu)
  ok('handoff ends with the current state',
    handoffRu.includes('улучши функцию handoff') && handoffRu.includes('текущее состояние'), handoffRu)
  for (const pair of [['en', 'Session arc:'], ['zh', '会话过程：']]) {
    const text = await handoffOf(hHand, 'sess-handoff', pair[0])
    ok('handoff arc is localized (' + pair[0] + ')', text.includes(pair[1]) && text.includes('0.3.2'), text)
  }

  /* Harness дописывает в поверхность AGENTS.md, runtime-context и каталог
     скиллов как user/message — это не запросы, в «ход сессии» они не идут. */
  const injected = [
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'почини баланс' }] } },
    { type: 'user/message', data: { source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: '<system-reminder> AGENTS.md' }] } },
    { type: 'user/message', data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'Current runtime context. This snapshot' }] } },
    { type: 'user/message', data: { source: { kind: 'skill-catalog' }, content: [{ type: 'text', text: '<system-reminder> A skill is' }] } },
    assistantEvent('нашёл причину'),
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AA==' } }] } },
    assistantEvent('сверил скриншот с платформой'),
  ]
  const hInjected = makeHarness()
  hInjected.services.sessionQuery = {
    readSurface: async () => ({ session: { cwd: '/tmp' }, events: injected }),
    filterEvents: async () => [],
  }
  mod.apply(hInjected.ctx, Object.assign({}, RATES, OFFLINE, { balanceEnabled: false }))
  const injectedHandoff = await handoffOf(hInjected, 'sess-injected', 'ru')
  ok('injected instructions are not a session step',
    !injectedHandoff.includes('system-reminder') && !injectedHandoff.includes('Current runtime context'), injectedHandoff)
  ok('an image-only message is a step of its own',
    injectedHandoff.includes('[изображение]') && injectedHandoff.includes('сверил скриншот'), injectedHandoff)

  /* Пользователь может дослать картинку отдельным сообщением в том же ходе:
     это один шаг, а не два. */
  const sameTurn = [
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'почини баланс' }] } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AA==' } }] } },
    assistantEvent('готово'),
  ]
  const hSame = makeHarness()
  hSame.services.sessionQuery = {
    readSurface: async () => ({ session: { cwd: '/tmp' }, events: sameTurn }),
    filterEvents: async () => [],
  }
  mod.apply(hSame.ctx, Object.assign({}, RATES, OFFLINE, { balanceEnabled: false }))
  const sameHandoff = await handoffOf(hSame, 'sess-same', 'ru')
  ok('two messages of one turn make one step',
    sameHandoff.includes('1. почини баланс [изображение]') && !sameHandoff.includes('2. '), sameHandoff)

  const longEvents = []
  for (let i = 1; i <= 30; i += 1) {
    longEvents.push(userEvent('запрос ' + i))
    longEvents.push(assistantEvent('ответ ' + i))
  }
  const hLong = makeHarness()
  hLong.services.sessionQuery = {
    readSurface: async () => ({ session: { cwd: '/tmp' }, events: longEvents }),
    filterEvents: async () => [],
  }
  mod.apply(hLong.ctx, Object.assign({}, RATES, OFFLINE, { balanceEnabled: false }))
  const longHandoff = await handoffOf(hLong, 'sess-long', 'ru')
  ok('a long session keeps both ends and marks the gap',
    longHandoff.includes('запрос 1') && longHandoff.includes('запрос 30') && longHandoff.includes('пропущено запросов'), longHandoff)
  ok('the skipped middle is not dumped', !longHandoff.includes('запрос 15'), longHandoff)

  console.log('per-provider rates and a flat tariff')
  /* Чужой провайдер со своими ставками: цену считаем по НИМ, но сезона DeepSeek
     у него нет — пик его ставки не удваивает и Пекин ему не указ. */
  const hFlat = makeHarness()
  mod.apply(hFlat.ctx, Object.assign({}, RATES, OFFLINE, {
    pricedProviders: [],
    providerRates: { cline: { freshRate: 0.5, cacheReadRate: 0.05, cacheWriteRate: 0.5, outputRate: 1.5, seasonal: false } },
    balanceEnabled: false,
  }))
  feedSession(hFlat, { header: { id: 'sess-flat' } }, {
    provider: 'cline',
    model: 'some/model',
    maxTokens: 8192,
    window: 200000,
    buckets: { uncachedInputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 50, outputTokens: 20 },
  })
  await tick()
  const flat = await statusOf(hFlat, 'sess-flat')
  eq('a provider with its own rates is priced', flat.config.priced, true)
  eq('the provider rates are used',
    flat.rates.fresh + '/' + flat.rates.cacheRead + '/' + flat.rates.cacheWrite + '/' + flat.rates.output, '0.5/0.05/0.5/1.5')
  eq('a flat provider has no DeepSeek season', flat.season, null)
  /* (100*0.5 + 900*0.05 + 50*0.5 + 20*1.5) / 1e6 = 0.00015 */
  eq('the step cost follows the provider rates', flat.current.costUsd, 0.00015)
  /* (100 + 900*(0.05/0.5) + 50*(0.5/0.5)) / 100000 = 0.0024 → 0.002 */
  eq('relative uses the provider rates', flat.current.relative, 0.002)

  console.log('a foreign provider can opt into the DeepSeek season')
  const hSeas = makeHarness()
  mod.apply(hSeas.ctx, Object.assign({}, RATES, OFFLINE, {
    pricedProviders: ['cline'],
    providerRates: { cline: { seasonal: true } },
    balanceEnabled: false,
  }))
  feedSession(hSeas, { header: { id: 'sess-seas' } }, {
    provider: 'cline',
    model: 'some/model',
    maxTokens: 8192,
    window: 200000,
    buckets: { uncachedInputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 50, outputTokens: 20 },
  })
  await tick()
  const seas = await statusOf(hSeas, 'sess-seas')
  ok('seasonal: true brings the tariff back', seas.season !== null && typeof seas.season.peak === 'boolean', JSON.stringify(seas.season))
  /* Базовые ставки общие; сезон применяется по факту момента, поэтому сверяем
     с ожидаемым множителем, а не с фиксированным числом. */
  eq('the default rates apply there', seas.rates.fresh, 0.15 * (seas.season.peak ? 2 : 1))

  console.log('a provider without a prompt cache')
  /* Кэша нет: cache-read/write всегда нули, и сигналы про кэш должны молчать —
     иначе cacheHitLow и coldPrefill висят на каждом шаге. Вход берём большой
     (>= base), чтобы coldPrefill точно сработал, если его не заглушить. */
  const cacheless = { uncachedInputTokens: 200000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 100 }
  const hNoCache = makeHarness()
  mod.apply(hNoCache.ctx, Object.assign({}, RATES, OFFLINE, {
    pricedProviders: [],
    providerRates: { nocache: { freshRate: 1, cacheReadRate: 0.1, cacheWriteRate: 1, outputRate: 2, seasonal: false, cached: false } },
    balanceEnabled: false,
  }))
  feedSession(hNoCache, { header: { id: 'sess-nocache' } }, {
    provider: 'nocache', model: 'plain', maxTokens: 8192, window: 200000, buckets: cacheless,
  })
  await tick()
  const noCache = await statusOf(hNoCache, 'sess-nocache')
  eq('a cacheless provider is reported to the client', noCache.config.cached, false)
  ok('no cache-hit or cold-prefill alarm without a cache',
    !noCache.warnings.some((w) => w.code === 'cacheHitLow' || w.code === 'coldPrefill'), JSON.stringify(noCache.warnings))
  /* (200000*1 + 100*2) / 1e6 = 0.2002: кэш-вёдра нулевые и на цену не влияют. */
  eq('the step cost ignores the cache buckets', noCache.current.costUsd, 0.2002)

  /* Тот же вход у кэширующего провайдера — оба сигнала обязаны сработать. */
  const hCached = makeHarness()
  mod.apply(hCached.ctx, Object.assign({}, RATES, OFFLINE, { balanceEnabled: false }))
  feedSession(hCached, { header: { id: 'sess-cached' } }, {
    provider: 'deepseek-official', model: 'deepseek-flash', maxTokens: 256000, window: 1000000, buckets: cacheless,
  })
  await tick()
  const caching = await statusOf(hCached, 'sess-cached')
  eq('a caching provider is reported as cached', caching.config.cached, true)
  ok('a caching provider still gets both cache alarms',
    caching.warnings.some((w) => w.code === 'cacheHitLow') && caching.warnings.some((w) => w.code === 'coldPrefill'),
    JSON.stringify(caching.warnings))

  console.log('tariff calendar: Chinese public holidays')
  /* DeepSeek: пик — будни 09:00–12:00 и 14:00–18:00 по Пекину, НО в гос.
     праздники Китая off-peak круглые сутки. 1–7 октября 2026 — Национальный
     день; 8 октября — первый рабочий день; 10 октября — рабочая суббота
     (перенос), но для DeepSeek выходные всё равно off-peak. */
  const bj = (y, mo, day, hh, mm) => new Date(Date.UTC(y, mo - 1, day, hh, mm) - 8 * 3600 * 1000)
  const nationalDay = new Set(Array.from({ length: 7 }, (_, i) => '2026-10-0' + (i + 1)))
  const octFirst = bj(2026, 10, 1, 9, 49)
  eq('a weekday peak is peak without a calendar', mod.isPeak(octFirst, new Set()), true)
  eq('National Day is off-peak even on a Thursday', mod.isPeak(octFirst, nationalDay), false)
  eq('the next working day is peak again', mod.isPeak(bj(2026, 10, 8, 9, 30), nationalDay), true)
  eq('a weekend stays off-peak', mod.isPeak(bj(2026, 10, 3, 10, 0), nationalDay), false)
  eq('a workday-adjusted Saturday stays off-peak', mod.isPeak(bj(2026, 10, 10, 10, 0), nationalDay), false)
  eq('countdown skips the whole 7-day holiday',
    mod.nextFlip(octFirst, nationalDay).valueOf(), bj(2026, 10, 8, 9, 0).valueOf())
  /* Пик — дорогие часы: цвет уходит в красный, вне пика остаётся зелёным.
     Клиент красит им баланс и время в чипе и панели. */
  eq('peak colour is red', mod.seasonAt(bj(2026, 10, 8, 9, 30), 2, new Set()).color, '#EF4444')
  eq('off-peak colour is green', mod.seasonAt(bj(2026, 10, 8, 20, 0), 2, new Set()).color, '#57C07C')
  eq('a holiday is green even in a weekday window', mod.seasonAt(octFirst, 2, nationalDay).color, '#57C07C')

  const h4 = makeHarness()
  const todayKey = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
  mod.apply(h4.ctx, Object.assign({}, RATES, OFFLINE, { holidays: [todayKey] }))
  feedSession(h4, { header: { id: 'sess-holiday' } }, {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    maxTokens: 256000,
    window: 1000000,
    buckets: { uncachedInputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 0, outputTokens: 5 },
  })
  await tick()
  const manual = await statusOf(h4, 'sess-holiday')
  eq('a manual holiday marks the day off-peak', manual.season.holiday, true)
  eq('a manual holiday counts as a known calendar', manual.season.holidayKnown, true)

  /* Второй запуск без сети должен поднять календарь с диска, а не потерять его. */
  const cacheDir = mkdtempSync(join(tmpdir(), 'ctx-gov-cache-'))
  const cacheYear = Number(todayKey.slice(0, 4))
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(join(cacheDir, 'holidays-' + cacheYear + '.json'),
    JSON.stringify({ year: cacheYear, dates: [todayKey], fetchedAt: 'test' }))
  const h5 = makeHarness()
  mod.apply(h5.ctx, Object.assign({}, RATES, OFFLINE, { holidayFetch: false, holidayCacheDir: cacheDir }))
  feedSession(h5, { header: { id: 'sess-cache' } }, {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    maxTokens: 256000,
    window: 1000000,
    buckets: { uncachedInputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 0, outputTokens: 5 },
  })
  await tick()
  const cached = await statusOf(h5, 'sess-cache')
  eq('the on-disk calendar is used offline', cached.season.holiday, true)
  eq('the cached calendar counts as known', cached.season.holidayKnown, true)

  console.log('cache-hit: session scope, honest percent')
  /* Живой случай: последний шаг 534912/535089 = 99.97% (старый Math.round давал
     «100%»), а по итогам сессии — 99.80%, как показывает сам harness. */
  const mixed = { header: { id: 'sess-mixed' } }
  feedSession(h, mixed, {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    maxTokens: 256000,
    window: 1000000,
    buckets: { uncachedInputTokens: 177, cacheReadTokens: 534912, cacheWriteTokens: 0, outputTokens: 705 },
    totals: { uncachedInputTokens: 199241, cacheReadTokens: 100769408, cacheWriteTokens: 0, outputTokens: 366594 },
  })
  await tick()
  const mix = await statusOf(h, 'sess-mixed')
  eq('context stays the last step', mix.current.prompt, 535089)
  eq('cache-hit uses session totals', mix.current.cacheHitPct, 99)
  eq('partial hit is never rounded to 100', mix.current.cacheHitText, '99.8')

  const full = { header: { id: 'sess-full' } }
  feedSession(h, full, {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    maxTokens: 256000,
    window: 1000000,
    buckets: { uncachedInputTokens: 0, cacheReadTokens: 5000, cacheWriteTokens: 0, outputTokens: 10 },
  })
  await tick()
  const f = await statusOf(h, 'sess-full')
  eq('a full hit is exactly 100', f.current.cacheHitText, '100')

  console.log('unknown window')
  const h2 = makeHarness({ llm: false })
  mod.apply(h2.ctx, Object.assign({}, RATES, OFFLINE, { balanceEnabled: true }))
  const bare = { header: { id: 'sess-bare' } }
  feedSession(h2, bare, {
    provider: 'cline',
    model: 'cohere/north-mini-code:free',
    maxTokens: 4096,
    buckets: { uncachedInputTokens: 7, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 3 },
  })
  await tick()
  const u = await statusOf(h2, 'sess-bare')
  eq('no invented threshold', u.config.compactThreshold, 0)
  eq('no invented window', u.config.windowTokens, 0)
  eq('request source is a code', u.config.windowSource, 'request')
  ok('windowUnknown warning', u.warnings.some((w) => w.code === 'windowUnknown'), JSON.stringify(u.warnings))
  eq('balance still gated', u.balance.state, 'other-provider')

  console.log('llm/stream fallback')
  const h3 = makeHarness({ projections: false })
  mod.apply(h3.ctx, Object.assign({}, RATES, OFFLINE, { balanceEnabled: false }))
  ok('fallback subscribed', Array.isArray(h3.hooks['llm/stream']) && h3.hooks['llm/stream'].length === 1)
  const onEvent = h3.hooks['session/event'][0]
  onEvent({ header: { id: 'sess-stream' } }, {
    type: 'request/header',
    data: { header: { config: { provider: 'cline', model: 'x/y', maxTokens: 4096 } } },
  })
  const stream = h3.hooks['llm/stream'][0]
  async function* chunks() {
    yield { type: 'usage', usage: { inputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 50, outputTokens: 20 } }
  }
  const tracked = stream({ sessionId: 'sess-stream' }, () => chunks())
  for await (const _chunk of tracked) { /* drain */ }
  const s = await statusOf(h3, 'sess-stream')
  eq('fallback buckets', s.current.cacheRead + '/' + s.current.cacheWrite, '900/50')
  eq('fallback cost', s.current.costUsd, null)

  console.log('client bundle')
  ok('module loader format', clientSource.includes('__ModuleLoader__'))
  for (const marker of ['uiIdentity', 'cacheRead', 'cacheWrite', 'other-provider', 'windowSources', 'cacheHitText', 'noPrice', 'balanceUnknown', 'money2', 'cfgInfo.priced !== false']) {
    ok('client has ' + marker, clientSource.includes(marker))
  }
  ok('client has no stale fallback bands', !clientSource.includes('temporary bands') && !clientSource.includes('полосы временные'))
  /* Каждый язык обязан иметь те же ключи, что en: отсутствие ключа рисует
     буквальное «undefined» вместо текста (баланс на не-DeepSeek провайдере). */
  const messages = clientMessages(clientSource)
  for (const lang of ['zh', 'ru']) {
    const diff = missingKeys(messages.en, messages[lang], '')
      .concat(missingKeys(messages[lang], messages.en, ''))
    ok('i18n ' + lang + ' has the same keys as en', diff.length === 0, 'differs: ' + diff.join(', '))
  }

  /* Кнопка compact — настоящий клик: проверяем, что она зовёт штатную команду
     harness, показывает занятость и не выдаёт успех за ошибку. */
  console.log('compact button')
  const compactRu = messages.ru.compact
  const compactCalls = []
  const okClick = await clickCompact(clientSource, {
    commands: {
      execute: (...args) => {
        compactCalls.push(args)
        return Promise.resolve({ ok: true, value: { result: { kind: 'success', text: 'Compacted 3 history items (~42 tokens).' } } })
      },
    },
  }, 'ru')
  ok('compact is registered in the composer', !!okClick.entry && okClick.entry.spec.order === 89)
  ok('compact renders its localized label',
    flattenText(okClick.button, []).join(' ').includes(compactRu.label), flattenText(okClick.button, []).join(' '))
  ok('compact runs the built-in /compact for this session',
    compactCalls.length === 1 && compactCalls[0][0] === 'sess-compact' && compactCalls[0][1] === '/compact' &&
      Array.isArray(compactCalls[0][2]) && compactCalls[0][2].length === 0,
    JSON.stringify(compactCalls))
  ok('compact shows a busy state first',
    okClick.harness.updates[0] && okClick.harness.updates[0].busy === true, JSON.stringify(okClick.harness.updates))
  const compactDone = okClick.harness.updates[okClick.harness.updates.length - 1]
  ok('compact confirms success in the UI language',
    compactDone && compactDone.text === compactRu.compacted && String(compactDone.tip).includes('Compacted 3'),
    JSON.stringify(okClick.harness.updates))

  const emptyClick = await clickCompact(clientSource, {
    commands: { execute: () => Promise.resolve({ ok: true, value: { result: { kind: 'success', text: 'No compactable history yet.' } } }) },
  }, 'ru')
  const emptyDone = emptyClick.harness.updates[emptyClick.harness.updates.length - 1]
  ok('compact says when there is nothing to compact',
    emptyDone && emptyDone.text === compactRu.nothing, JSON.stringify(emptyDone))

  const refusedClick = await clickCompact(clientSource, {
    commands: { execute: () => Promise.resolve({ ok: false, error: { code: 'refused', message: 'compaction is busy' } }) },
  }, 'en')
  const refused = refusedClick.harness.updates[refusedClick.harness.updates.length - 1]
  ok('compact reports a refused command',
    refused && refused.text === messages.en.compact.failed && refused.tip === 'compaction is busy', JSON.stringify(refused))

  const handlerErrorClick = await clickCompact(clientSource, {
    commands: { execute: () => Promise.resolve({ ok: true, value: { result: { kind: 'error', text: 'Compaction is unavailable because this process has an active compaction.' } } }) },
  }, 'en')
  const handlerError = handlerErrorClick.harness.updates[handlerErrorClick.harness.updates.length - 1]
  ok('compact shows the handler error text',
    handlerError && handlerError.text === messages.en.compact.failed &&
      String(handlerError.tip).includes('active compaction'), JSON.stringify(handlerError))

  const noChannelClick = await clickCompact(clientSource, null, 'zh')
  ok('compact without a command channel says so',
    noChannelClick.harness.updates[0] && noChannelClick.harness.updates[0].text === messages.zh.compact.noChannel,
    JSON.stringify(noChannelClick.harness.updates))


  /* Цена — только там, где плагин знает ставки: на не-DeepSeek провайдере её нет
     ни в чипе, ни в панели, ни в подсказке, и множитель тарифа тоже не показываем. */
  console.log('client render: price and season only where they belong')
  /* season null — так host отвечает и на не-DeepSeek, и на плоский тариф. */
  const unpricedPayload = statusPayload()
  const flatPayload = statusPayload({
    config: { base: 100000, compactThreshold: 126272, windowTokens: 200000, reservedTokens: 8192, route: 'other/model', windowSource: 'catalog', provider: 'other', priced: true },
    current: { session: 's', prompt: 1050, fresh: 100, cacheRead: 900, cacheWrite: 50, output: 20, freshDelta: 100, cacheHitPct: 86, cacheHitText: '86', relative: 0.002, costUsd: 0.00015, band: 0, ts: 1 },
    rates: { fresh: 0.5, cacheRead: 0.05, cacheWrite: 0.5, output: 1.5 },
  })
  const deepseekPayload = statusPayload({
    config: { base: 100000, compactThreshold: 678464, windowTokens: 1000000, reservedTokens: 256000, route: 'deepseek-official/deepseek-flash', windowSource: 'catalog', provider: 'deepseek-official', priced: true },
    current: { session: 's', prompt: 1050, fresh: 100, cacheRead: 900, cacheWrite: 50, output: 20, freshDelta: 100, cacheHitPct: 86, cacheHitText: '86', relative: 0.015, costUsd: 0.0013, band: 0, ts: 1 },
    rates: { fresh: 0.3, cacheRead: 0.006, cacheWrite: 0.3, output: 1.2 },
    season: { peak: true, holiday: false, countdown: '2h', multiplier: 2, beijing: { weekdayIndex: 4, clock: '10:00' }, color: '#EF4444', holidayKnown: true },
    balance: { ok: true, state: 'ok', source: 'api-key', currency: 'USD', total: 8.95, granted: 0, toppedUp: 8.95, isAvailable: true },
  })
  /* Второй кошелёк в другой валюте: показываем припиской, не складывая с USD. */
  const otherCurrencyPayload = statusPayload({
    config: { base: 100000, compactThreshold: 678464, windowTokens: 1000000, reservedTokens: 256000, route: 'deepseek-official/deepseek-flash', windowSource: 'catalog', provider: 'deepseek-official', priced: true },
    current: { session: 's', prompt: 1050, fresh: 100, cacheRead: 900, cacheWrite: 50, output: 20, freshDelta: 100, cacheHitPct: 86, cacheHitText: '86', relative: 0.015, costUsd: 0.0013, band: 0, ts: 1 },
    rates: { fresh: 0.3, cacheRead: 0.006, cacheWrite: 0.3, output: 1.2 },
    balance: { ok: true, state: 'ok', source: 'account', currency: 'USD', total: 48.79, granted: 29.53, toppedUp: 19.26, isAvailable: true, others: [{ currency: 'CNY', total: 1.45, granted: 1.45, toppedUp: 0 }] },
  })
  /* Провайдер без кэша: цену показываем, но без кэш-строк и кэш-ставок. */
  const noCachePayload = statusPayload({
    config: { base: 100000, compactThreshold: 126272, windowTokens: 200000, reservedTokens: 8192, route: 'other/model', windowSource: 'catalog', provider: 'other', priced: true, cached: false },
    current: { session: 's', prompt: 1000, fresh: 1000, cacheRead: 0, cacheWrite: 0, output: 100, freshDelta: 1000, cacheHitPct: 0, cacheHitText: '0', relative: 0.01, costUsd: 0.0012, band: 0, ts: 1 },
    rates: { fresh: 1, cacheRead: 0.1, cacheWrite: 1, output: 2 },
  })
  for (const lang of ['en', 'ru', 'zh']) {
    const M = messages[lang]
    /* Строки про тариф ловим по уникальным подписям: у zh «费率» — часть
       подписи строки ставок, поэтому по ней одну судить нельзя. */
    const seasonRows = (text) => text.includes(M.rows.tariffFlip) || text.includes(M.rows.beijing)
    const priceRows = (text) => text.includes(M.rows.cost) && text.includes(M.rows.rates)

    const unpriced = clientRender(clientSource, unpricedPayload, lang)
    ok('no price on a provider without rates (' + lang + ')',
      !unpriced.includes(M.noPrice) && !priceRows(unpriced) && !seasonRows(unpriced) && !unpriced.includes('×2'),
      unpriced)
    ok('no undefined text off DeepSeek (' + lang + ')', !unpriced.includes('undefined'), unpriced)

    /* Плоский чужой провайдер: цена есть (свои ставки), сезона DeepSeek нет. */
    const flat = clientRender(clientSource, flatPayload, lang)
    ok('a flat provider shows its price (' + lang + ')', flat.includes('$0.0001') && priceRows(flat), flat)
    ok('a flat provider shows no DeepSeek season (' + lang + ')',
      !seasonRows(flat) && !flat.includes('×2'), flat)

    const seasonal = clientRender(clientSource, deepseekPayload, lang)
    ok('a seasonal provider shows the tariff (' + lang + ')',
      priceRows(seasonal) && seasonRows(seasonal) && seasonal.includes('×2') && seasonal.includes('$0.0013'),
      seasonal)

    /* Второй кошелёк в юанях виден припиской, а не растворяется в долларах. */
    const withOthers = clientRender(clientSource, otherCurrencyPayload, lang)
    ok('the other currency is shown (' + lang + ')',
      withOthers.includes('$48.79') && withOthers.includes('+ ¥1.45'), withOthers)

    /* Провайдер без кэша: ни строк, ни ставок, ни процента кэша. */
    const cacheless = clientRender(clientSource, noCachePayload, lang)
    ok('no cache rows on a cacheless provider (' + lang + ')',
      !cacheless.includes(M.rows.cacheRead) && !cacheless.includes(M.rows.cacheWrite) &&
        !cacheless.includes(M.rows.cacheHit) && !cacheless.includes('0%'),
      cacheless)
    ok('a cacheless provider drops the cache rates (' + lang + ')',
      cacheless.includes(M.ratesFmt(noCachePayload.rates, false)) &&
        !cacheless.includes(M.ratesFmt(noCachePayload.rates, true)),
      cacheless)
  }

  console.log('badge placement')
  /* Все три места зарегистрированы, но рендерится только сохранённое. */
  const placed = clientTree(clientSource, flatPayload, 'en')
  const slotIds = placed.registered.map((item) => item.spec.id)
  ok('the badge is registered in the header, composer and sidebar',
    slotIds.includes('context-governor') && slotIds.includes('context-governor-composer') &&
      slotIds.includes('context-governor-sidebar'), slotIds.join(', '))

  const headerShown = clientTree(clientSource, flatPayload, 'en', { slot: 'header' })
  const composerHidden = clientTree(clientSource, flatPayload, 'en', { slot: 'composer' })
  ok('the badge renders only in the saved place',
    flattenText(headerShown.node, []).join(' | ').includes('ctx 1k') && composerHidden.node === null,
    JSON.stringify(flattenText(composerHidden.node, [])))

  const savedSidebar = clientTree(clientSource, flatPayload, 'en', { slot: 'sidebar', place: 'sidebar', wide: true })
  ok('a saved sidebar place survives a reload',
    savedSidebar.node !== null && flattenText(savedSidebar.node, []).join(' | ').includes('ctx 1k'),
    JSON.stringify(flattenText(savedSidebar.node, [])))

  /* В сайдбаре cache-hit не дублируется: он виден в штатной строке статуса. */
  const headerChip = findButton(clientTree(clientSource, deepseekPayload, 'en').node, 'ctx')
  const sidebarChip = findButton(savedSidebar.node, 'ctx')
  const headerChipText = flattenText(headerChip.children, []).join('')
  const sidebarChipText = flattenText(sidebarChip.children, []).join('')
  ok('the sidebar chip drops cache-hit',
    !sidebarChipText.includes('86%') && headerChipText.includes('86%'), sidebarChipText)

  /* Свёрнутый сайдбар — иконка вместо плашки, клик по ней открывает панель. */
  const collapsed = clientTree(clientSource, deepseekPayload, 'en', { slot: 'sidebar', place: 'sidebar', wide: false })
  const collapsedChip = findButton(collapsed.node)
  const collapsedText = flattenText(collapsedChip.children, []).join('')
  ok('a collapsed sidebar shows the badge as an icon',
    collapsedText === '◐' && typeof collapsedChip.props.title === 'string' && collapsedChip.props.title.length > 0,
    collapsedText + ' / ' + collapsedChip.props.title)

  /* Кнопка места стоит рядом с языком и запоминает следующее место. */
  const cycling = clientTree(clientSource, deepseekPayload, 'en', { place: 'header' })
  const placeButton = findButton(cycling.node, '⇄')
  ok('the place button is next to the language switch',
    placeButton !== null && placeButton.props.title.includes(messages.en.place.header) &&
      placeButton.props.title.includes(messages.en.place.composer),
    placeButton && placeButton.props.title)
  const firstHop = clientTree(clientSource, deepseekPayload, 'en', { place: 'header', clicks: 1 })
  ok('the place button stores the next place',
    firstHop.stored['dsh-context-governor.place'] === 'composer', JSON.stringify(firstHop.stored))
  const secondHop = clientTree(clientSource, deepseekPayload, 'en', { place: 'header', clicks: 2 })
  ok('the place button walks header → composer → sidebar',
    secondHop.stored['dsh-context-governor.place'] === 'sidebar', JSON.stringify(secondHop.stored))
  const thirdHop = clientTree(clientSource, deepseekPayload, 'en', { place: 'header', clicks: 3 })
  ok('the place button cycles back to the header',
    thirdHop.stored['dsh-context-governor.place'] === 'header', JSON.stringify(thirdHop.stored))

  ok('the place tooltip is localized',
    messages.ru.placeTip(messages.ru.place.header, messages.ru.place.composer).indexOf('Бейдж') !== -1 &&
      messages.zh.placeTip(messages.zh.place.sidebar, messages.zh.place.header).indexOf('胶囊') !== -1,
    messages.ru.placeTip(messages.ru.place.header, messages.ru.place.composer))

  console.log('')
  console.log(passed + ' passed, ' + failed + ' failed')
  if (failed > 0) process.exit(1)
}

main().catch((error) => {
  console.error('smoke test crashed: ' + (error && error.stack ? error.stack : error))
  process.exit(1)
})
