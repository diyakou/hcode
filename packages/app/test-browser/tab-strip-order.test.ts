import { expect, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { createTabStripOrder } from "@/shell/titlebar/tab-order"

test("tab positions follow visibility and reordering without recomputing existing keys", () => {
  const initial = Array.from({ length: 50 }, (_, index) => ({ id: `tab-${index}` }))
  const [tabs, setTabs] = createSignal(initial)
  const [hidden, setHidden] = createSignal("tab-1")
  let calls = 0
  const setup = createRoot((dispose) => ({
    dispose,
    order: createTabStripOrder(
      tabs,
      (tab) => {
        calls += 1

        return tab.id
      },
      (_, key) => key !== hidden(),
    ),
  }))

  try {
    expect(setup.order.positions().get("tab-2")).toBe(1)
    expect(setup.order.positions().has("tab-1")).toBe(false)
    setHidden("")
    setTabs([...initial].reverse())
    expect(setup.order.positions().get("tab-1")).toBe(48)
    expect(setup.order.byKey().get("tab-1")).toBe(initial[1])
    expect(calls).toBe(50)
    setTabs([{ id: "new" }, ...tabs().slice(1)])
    expect(setup.order.visibleTabIds()[0]).toBe("new")
    expect(setup.order.byKey().has("tab-49")).toBe(false)
    expect(calls).toBe(51)
  } finally {
    setup.dispose()
  }
})
