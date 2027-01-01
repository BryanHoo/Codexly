/** 默认虚拟窗口连续且有序。只在必要时保留一行，让滚轮移出视口后键盘仍有焦点。 */
export function keepFocusedRow(indices: number[], focusedIndex: number): number[] {
  const start = indices[0];
  if (focusedIndex < 0 || start === undefined) return indices;
  if (focusedIndex < start) return [focusedIndex, ...indices];
  return focusedIndex >= start + indices.length ? [...indices, focusedIndex] : indices;
}

/** 虚拟行挂载前无法聚焦；只完成键盘请求指定的目标，避免初次渲染或普通滚动抢走输入焦点。 */
export function focusMountedVirtualTreeRow(
  row: HTMLElement | null,
  itemId: string,
  pending: { current: string | null },
): void {
  if (!row || pending.current !== itemId) return;
  const target = row.querySelector<HTMLElement>('[role="treeitem"]');
  if (!target) return;
  pending.current = null;
  const active = row.ownerDocument.activeElement;
  // 请求尚未完成时用户若已移到其他输入区，不能在迟到挂载时夺回焦点。
  if (
    active &&
    active !== row.ownerDocument.body &&
    !row.closest('[role="tree"]')?.contains(active)
  )
    return;
  target.focus({ preventScroll: true });
}
