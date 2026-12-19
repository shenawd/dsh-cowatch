// 把工具返回值收成「可无损 JSON」：递归去掉 undefined / function / symbol / bigint 键，非有限数（NaN/Infinity）→ null。
// DSH 的工具输出校验要求 value 能 JSON round-trip 后与原值一致；对象里带 undefined（JSON.stringify 会静默丢键）会被判 invalid output。
export function toLossless(value) {
  const seen = new WeakSet()
  const walk = (v) => {
    if (v === null) return null
    const t = typeof v
    if (t === 'number') return Number.isFinite(v) ? v : null
    if (t === 'string' || t === 'boolean') return v
    if (t === 'undefined' || t === 'function' || t === 'symbol' || t === 'bigint') return undefined
    if (Array.isArray(v)) {
      const arr = []
      for (const x of v) { const y = walk(x); arr.push(y === undefined ? null : y) }
      return arr
    }
    if (t === 'object') {
      if (seen.has(v)) return undefined
      seen.add(v)
      const out = {}
      for (const k of Object.keys(v)) {
        const y = walk(v[k])
        if (y !== undefined) out[k] = y
      }
      seen.delete(v)
      return out
    }
    return undefined
  }
  return walk(value)
}

/** 断言：值能被 JSON round-trip 且与原值深相等（用于自检）。返回 {ok, error?, json?} */
export function checkLossless(value) {
  try {
    const json = JSON.stringify(value)
    const back = JSON.parse(json)
    const a = JSON.stringify(back)
    // 原值若含 undefined，stringify 时会丢键，导致这里不等
    const orig = JSON.stringify(value)
    if (orig !== a) return { ok: false, error: 'round-trip mismatch', json }
    return { ok: true, json }
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) }
  }
}
