// 版本号比较（语义化版本的够用子集）：1.2.3、v1.2.3、1.2.3-beta.1
// 规则：先比 主.次.修订；数字相同时，正式版 > 预发布版；两个预发布版按标识逐段比较。

interface Parsed {
  nums: [number, number, number]
  pre: string[]
}

export function parseVersion(v: string): Parsed | null {
  const m = /^\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?\s*$/.exec(v ?? '')
  if (!m) return null
  return { nums: [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)], pre: m[4] ? m[4].split('.') : [] }
}

/** a > b 返回正数，a < b 返回负数，相等返回 0；无法解析时返回 NaN */
export function cmpVersion(a: string, b: string): number {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (!pa || !pb) return NaN
  for (let i = 0; i < 3; i++) if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i] ? 1 : -1
  if (!pa.pre.length && !pb.pre.length) return 0
  if (!pa.pre.length) return 1
  if (!pb.pre.length) return -1
  const n = Math.max(pa.pre.length, pb.pre.length)
  for (let i = 0; i < n; i++) {
    const x = pa.pre[i]
    const y = pb.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) return Number(x) > Number(y) ? 1 : -1
    if (xn) return -1
    if (yn) return 1
    return x > y ? 1 : -1
  }
  return 0
}

export const isNewer = (remote: string, current: string): boolean => cmpVersion(remote, current) > 0
