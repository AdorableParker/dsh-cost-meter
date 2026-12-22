/**
 * Kedaya 官方定价渠道（本 fork 的本地补丁）。
 *
 * 数据源（均只读，不产生模型推理费用）：
 *  - GET https://kedaya.ai/api/v1/model-plaza        匿名公开，17 个分组的官方价与倍率
 *  - GET https://kedaya.ai/v1/account/key            API Key 绑定分组
 *  - GET https://kedaya.ai/v1/account/groups         分组实时生效倍率（含峰时/个人倍率）
 *
 * 计价口径（关键）：Kedaya 内置「1 CNY 充值 = 1 USD 余额」，页面标注的 USD 单价
 * 数值即用户实际支付的人民币金额。因此写入 prices.custom 时标 currency: 'CNY'，
 * 插件按 CNY 记账并折算内部 USD，再按汇率展示回 CNY，最终显示额与真实扣款一致。
 * 单价 = model-plaza 官方价(每 token) × effective_rate_multiplier × 1e6。
 * 手改过的 custom 条目按指纹基线保护，不被自动同步覆盖。
 */
import { createHash } from 'node:crypto'
import { readFileSync, statSync, writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { applyConfigPatch } from './store.js'
import { fetchWithRetry, readJsonBounded } from './net.js'
import { withLedgerLock } from './ledger-persistence.js'

export const KEDAYA_REFRESH_MS = 3600_000
const PLAZA_URL = 'https://kedaya.ai/api/v1/model-plaza'
const ACCOUNT_BASE = 'https://kedaya.ai'

/** DSH 模型 provider ID -> 凭据库变量名。 */
export const KEDAYA_ROUTES = {
  'kedaya-gpt': 'KEDAYA_GPT_API_KEY',
  'kedaya-claude': 'KEDAYA_CLAUDE_API_KEY',
  'kedaya-deepseek': 'KEDAYA_DEEPSEEK_API_KEY',
}

/** 顺序无关的稳定序列化：键序不同（手写/脚本写入）不视为价格被改过。 */
const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((out, key) => {
      if (value[key] !== undefined) out[key] = canonical(value[key])
      return out
    }, {})
  }
  return value
}

const fingerprint = (entry) => {
  if (!entry || typeof entry !== 'object') return null
  const { sourceUrl, checkedAt, notes, ...rates } = entry
  return createHash('sha256').update(JSON.stringify(canonical(rates))).digest('hex')
}

/** 冷却与指纹基线独立落盘，避免账本体积影响刷新。 */
function createKedayaRefreshState(ledgerPath, now = Date.now) {
  const path = ledgerPath + '.kedaya-prices.json'
  const read = (time) => {
    let raw
    try {
      if (statSync(path).size <= 65536) raw = JSON.parse(readFileSync(path, 'utf8'))
    } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error }
    const stamp = (v) => Number.isSafeInteger(v) && v > 0 && v <= time + KEDAYA_REFRESH_MS ? v : 0
    return {
      fetchedAt: stamp(raw?.fetchedAt),
      attemptedAt: stamp(raw?.attemptedAt),
      hashes: raw?.hashes && typeof raw.hashes === 'object' && !Array.isArray(raw.hashes) ? raw.hashes : {},
    }
  }
  const fresh = (state, time) => Math.max(state.fetchedAt, state.attemptedAt) > 0
    && time - Math.max(state.fetchedAt, state.attemptedAt) < KEDAYA_REFRESH_MS
  const update = (change) => withLedgerLock(path, () => {
    const time = now(), state = read(time)
    if (!change(state, time)) return state
    const temp = path + '.' + process.pid + '-' + randomUUID() + '.tmp'
    try {
      writeFileSync(temp, JSON.stringify(state), { encoding: 'utf8', flag: 'wx' })
      renameSync(temp, path)
    } finally {
      try { unlinkSync(temp) } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    return state
  }, 0)
  return {
    retryAfterMs() {
      const time = now(), state = read(time)
      return Math.max(0, KEDAYA_REFRESH_MS - (time - Math.max(state.fetchedAt, state.attemptedAt)))
    },
    claim() {
      try {
        const time = now()
        if (fresh(read(time), time)) return false
        return !!update((state, t) => {
          if (fresh(state, t)) return false
          state.attemptedAt = t
          return true
        })
      } catch (error) { if (error.code === 'EBUSY') return false; throw error }
    },
    savedHashes() { return read(now()).hashes },
    success(hashes) {
      try { update((state, t) => { state.fetchedAt = Math.max(state.fetchedAt, t); state.hashes = hashes; return true }) }
      catch (error) { if (error.code !== 'EBUSY') throw error }
    },
  }
}

function priceFromRate(pricing, multiplier) {
  const p = pricing || {}
  const out = {}
  if (typeof p.cache_read_price === 'number') out.cacheHit = p.cache_read_price * multiplier * 1e6
  if (typeof p.input_price === 'number') out.cacheMiss = p.input_price * multiplier * 1e6
  if (typeof p.output_price === 'number') out.output = p.output_price * multiplier * 1e6
  const cw = p.cache_write_price ?? p.cache_write_1h_price
  if (typeof cw === 'number') out.cacheWrite = cw * multiplier * 1e6
  return out
}

const round = (v) => typeof v === 'number' ? Math.round(v * 1e6) / 1e6 : v

async function getJson(url, { headers = {}, signal, fetchImpl } = {}) {
  const response = await fetchWithRetry(url, {
    headers: { 'user-agent': 'dsh-cost-meter (kedaya priced channel)', redirect: 'error', ...headers },
    signal,
  }, { attempts: 2, fetchImpl })
  if (!response.ok) {
    try { await response.body?.cancel?.() } catch {}
    throw new Error(`HTTP ${response.status}`)
  }
  return readJsonBounded(response, 4 * 1024 * 1024, { signal })
}

/**
 * @param ledger - Ledger 实例。
 * @param resolveKey - async (name) => string|null，从 DSH 凭据库/环境变量解析密钥。
 */
export function createKedayaPriceRefresh(ledger, { resolveKey, fetchImpl, timeoutMs = 25000, now = Date.now } = {}) {
  const refreshState = createKedayaRefreshState(ledger.path, now)
  let active = true, pending = null, controller = null
  const refresh = ({ automatic = false } = {}) => {
    if (!active || ledger.closed) return Promise.reject(new Error('Kedaya price refresh disposed'))
    if (pending) return pending
    controller = new AbortController()
    const signal = controller.signal
    const timer = setTimeout(() => controller?.abort(new Error('Kedaya price refresh timed out')), timeoutMs)
    timer.unref?.()
    pending = (async () => {
      if (automatic && !refreshState.claim()) return { count: 0, skipped: true, retryAfterMs: refreshState.retryAfterMs() }
      const plaza = await getJson(PLAZA_URL, { signal, fetchImpl })
      if (plaza?.code !== 0 || !Array.isArray(plaza?.data?.groups)) throw new Error('invalid model-plaza response')
      const groups = plaza.data.groups
      // 网络等待后读取当前配置，保留期间的其他设置改动。
      const previous = ledger.config.prices?.custom ?? {}
      const overrides = { ...ledger.config.priceOverrides }
      const merged = { ...previous }
      const savedHashes = refreshState.savedHashes()
      const nextHashes = { ...savedHashes }
      let count = 0
      for (const [provider, varName] of Object.entries(KEDAYA_ROUTES)) {
        const key = typeof resolveKey === 'function' ? await resolveKey(varName) : null
        if (!key) continue
        signal.throwIfAborted()
        const hdr = { Authorization: `Bearer ${key}` }
        let keyInfo, groupInfo
        try {
          keyInfo = await getJson(`${ACCOUNT_BASE}/v1/account/key`, { headers: hdr, signal, fetchImpl })
          groupInfo = await getJson(`${ACCOUNT_BASE}/v1/account/groups`, { headers: hdr, signal, fetchImpl })
        } catch (error) {
          // 单个 key 所属分组停用/失效不影响其余渠道。
          console.warn(`[dsh-cost-meter] Kedaya ${provider} 查询失败(保留原价格): ${String(error?.message ?? error)}`)
          continue
        }
        if (keyInfo?.is_usable !== true) continue
        const bound = (keyInfo.groups || []).find((g) => g.primary) || (keyInfo.groups || [])[0]
        if (!bound) continue
        const liveGroup = (groupInfo?.groups || []).find((g) => g.name === bound.name)
        const multiplier = liveGroup?.effective_rate_multiplier ?? liveGroup?.resolved_rate_multiplier ?? bound.rate_multiplier
        const groupData = groups.find((g) => g.name === bound.name)
        if (!groupData || !Number.isFinite(multiplier)) continue
        for (const model of groupData.models || []) {
          const p = model.pricing
          if (!p || p.billing_mode !== 'token') continue
          const base = priceFromRate(p, multiplier)
          if (!Number.isFinite(base.cacheMiss) && !Number.isFinite(base.output)) continue
          const entry = {
            cacheHit: round(base.cacheHit ?? 0),
            cacheMiss: round(base.cacheMiss ?? 0),
            output: round(base.output ?? 0),
            cacheWrite: round(base.cacheWrite ?? base.cacheHit ?? 0),
            billingMode: 'flat',
            currency: 'CNY',
          }
          const intervals = p.intervals || []
          const high = intervals.length > 1 ? intervals.find((i) => i.min_tokens >= 100000) : null
          if (high) {
            const lc = priceFromRate(high, multiplier)
            entry.longContext = {
              aboveInputTokens: high.min_tokens,
              cacheHit: round(lc.cacheHit ?? 0),
              cacheMiss: round(lc.cacheMiss ?? 0),
              output: round(lc.output ?? 0),
              cacheWrite: round(lc.cacheWrite ?? 0),
            }
          }
          const id = `${provider}:${model.name}`
          const hash = fingerprint(entry)
          if (Object.hasOwn(previous, id)) {
            // 手改过的条目不覆盖；仅当与上次同步指纹一致时更新。
            if (savedHashes[id] !== undefined && fingerprint(previous[id]) !== savedHashes[id]) continue
            if (savedHashes[id] === undefined && fingerprint(previous[id]) !== hash) continue
          }
          merged[id] = entry
          overrides[id] = '__custom__'
          nextHashes[id] = hash
          count++
        }
      }
      signal.throwIfAborted()
      if (!active || ledger.closed) throw new Error('Kedaya price refresh disposed')
      const { config, errors } = applyConfigPatch(ledger.config, {
        prices: { ...ledger.config.prices, custom: merged },
        priceOverrides: overrides,
      })
      if (errors.length) throw new Error(errors.join(';'))
      ledger.config = config
      ledger.scheduleWrite()
      ledger.flush()
      if (!ledger.pendingWrite) refreshState.success(nextHashes)
      return { count }
    })().finally(() => { clearTimeout(timer); pending = null; controller = null })
    return pending
  }
  return { refresh, dispose() { active = false; controller?.abort(new Error('Kedaya price refresh disposed')) } }
}
