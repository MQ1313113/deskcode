/** 正式更新只接受无预发布后缀的 vX.Y.Z；绝不跨入 Preview / ClassicPreview。 */
export const isStableUpdateVersion = (value: unknown): value is string =>
  typeof value === 'string' && /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)

export function assertStableRelease(release: { tag_name?: unknown; draft?: unknown; prerelease?: unknown }): void {
  if (!release || release.draft || release.prerelease || !isStableUpdateVersion(release.tag_name)) {
    throw new Error('更新源返回的不是正式稳定版本；已拒绝预发布、预览版或无效版本。')
  }
}

/** 必须同时匹配正式产品、当前发布版本和本机安装形态，不能只比较文件后缀。 */
export function stableUpdateAsset<T extends { name: string; state?: string }>(release: { tag_name: string; assets: T[] }, key: string): T | undefined {
  assertStableRelease(release)
  const name = `DeskCode-${release.tag_name.replace(/^v/, '')}-${key}`
  return (release.assets || []).find(asset => asset.name === name && (!asset.state || asset.state === 'uploaded'))
}
