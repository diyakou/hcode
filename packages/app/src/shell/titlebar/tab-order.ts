import { createMemo, mapArray } from "solid-js"

/** Keep tab keys stable across moves and share one visible index between all sortable rows. */
export function createTabStripOrder<T>(tabs: () => T[], keyOf: (tab: T) => string, visible: (tab: T, key: string) => boolean) {
  const rows = createMemo(mapArray(tabs, (tab) => ({ tab, key: keyOf(tab) })))
  const byKey = createMemo(() => new Map(rows().map((row) => [row.key, row.tab] as const)))
  const visibleTabs = createMemo(() => rows().filter((row) => visible(row.tab, row.key)))
  const visibleTabIds = createMemo(() => visibleTabs().map((row) => row.key))
  const positions = createMemo(() => new Map(visibleTabIds().map((key, index) => [key, index] as const)))

  return { rows, byKey, visibleTabs, visibleTabIds, positions }
}

/** The nearest other tab in the offset's direction, wrapping around, that `include` accepts. */
export function adjacentTabKey(
  order: string[],
  current: string | undefined,
  offset: -1 | 1,
  include: (key: string) => boolean = () => true,
) {
  if (!current) return
  const index = order.indexOf(current)

  if (index === -1) return

  return Array.from(
    { length: order.length - 1 },
    (_, step) => order[(index + offset * (step + 1) + order.length) % order.length],
  ).find(include)
}

export function mergeVisibleTabOrder(all: string[], current: string[], next: string[]) {
  const visible = new Set(current)
  const reordered = next.values()

  return all.map((key) => (visible.has(key) ? (reordered.next().value ?? key) : key))
}
