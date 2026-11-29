const searchPreviewLimit = 10;

/** “全部”按分类预览首页，先截取再生成结果行，使渲染、键盘导航和计数使用同一份列表。 */
export function visibleSearchResults<Result>(
  results: readonly Result[] | undefined,
  preview: boolean,
): readonly Result[] {
  if (!results) return [];
  return preview && results.length > searchPreviewLimit
    ? results.slice(0, searchPreviewLimit)
    : results;
}
