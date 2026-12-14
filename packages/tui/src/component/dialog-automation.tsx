import { Show, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { useClient } from "../context/client"
import { useTheme } from "../context/theme"
import { DIALOG_LIST_INSET } from "../ui/dialog"
import { DialogSelect, type DialogSelectOption, type DialogSelectRef } from "../ui/dialog-select"

export function DialogAutomation() {
  const api = useClient().api.experimental.automation
  const theme = useTheme().surface("dialog")
  type Items = Awaited<ReturnType<typeof api.list>>
  type Item = Items[number]
  const [state, set] = createStore<{
    items: Items
    selected?: Item
    busy: boolean
    confirm: boolean
    error: string
  }>({ items: [], busy: false, confirm: false, error: "" })

  let list: DialogSelectRef<string> | undefined
  let query = ""
  let focus: string | undefined

  const refresh = async (action?: () => Promise<unknown>) => {
    if (state.busy) return
    focus = state.selected?.id ?? list?.selected?.value ?? focus
    set({ busy: true, error: "" })
    if (action) {
      try {
        await action()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        set({ busy: false, confirm: false, error: `Action failed: ${message}` })
        return
      }
    }
    try {
      set("items", await api.list({}))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const prefix = action ? "Action succeeded. Refresh failed" : "Refresh failed"
      set({ items: [], error: `${prefix}: ${message}` })
    } finally {
      set({ busy: false, selected: undefined, confirm: false })
      if (focus) list?.moveTo(focus)
    }
  }

  const back = () => {
    if (state.busy) return
    if (state.confirm) return set("confirm", false)
    set({ selected: undefined, error: "" })
  }

  const trigger = (item: Item) => {
    const t = item.trigger
    switch (t.type) {
      case "event":
        return `Event: ${t.server} / ${t.event}`
      case "in":
        return `In ${t.in}`
      case "every":
        return `Every ${t.every}`
      case "at":
        return `At ${t.at} (${item.tz})`
      case "cron":
        return `Cron: ${t.cron} (${item.tz})`
    }
  }

  const options = (item: Item): DialogSelectOption<string>[] => {
    const input = { automationID: item.id }
    if (state.confirm) {
      return [
        { title: "Cancel", value: "cancel", onSelect: () => set("confirm", false) },
        { title: "Confirm deletion", value: "confirm", onSelect: () => void refresh(() => api.delete(input)) },
      ]
    }
    const actions: DialogSelectOption<string>[] = []
    if (item.status === "active" && item.trigger.type !== "event") {
      actions.push({ title: "Run now", value: "run", onSelect: () => void refresh(() => api.run(input)) })
    }
    if (item.status === "active") {
      actions.push({ title: "Pause", value: "pause", onSelect: () => void refresh(() => api.pause(input)) })
    }
    if (item.status === "paused") {
      actions.push({ title: "Resume", value: "resume", onSelect: () => void refresh(() => api.resume(input)) })
    }
    actions.push({ title: "Delete…", value: "delete", onSelect: () => set("confirm", true) })
    actions.push({ title: "Back", value: "back", onSelect: back })
    return actions
  }

  const empty = (fallback: string) => (
    <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
      <text fg={state.error ? theme.text.feedback.error.base : theme.text.muted} wrapMode="word">
        {state.busy ? "Loading…" : state.error || fallback}
      </text>
    </box>
  )

  onMount(() => void refresh())
  return (
    <Show
      when={state.selected}
      keyed
      fallback={
        <DialogSelect
          title={state.busy ? "Loading automations…" : "Manage automations"}
          placeholder="Search automations"
          locked={state.busy}
          preserveSelection
          ref={(ref) => {
            list = ref
            if (query) ref.setFilter(query)
            // Filtering selects the first match before we can restore the saved row.
            queueMicrotask(() => {
              if (list === ref && focus) ref.moveTo(focus)
            })
          }}
          onFilter={(value) => {
            query = value
          }}
          options={state.items.map((item) => ({
            title: item.name,
            value: item.id,
            footer: item.status,
            truncateTitle: true,
            details: [
              `Target session: ${item.sessionID}`,
              trigger(item),
              `Next run: ${item.nextDueAt === undefined ? "Not scheduled" : new Date(item.nextDueAt).toLocaleString()}`,
            ],
            onSelect: () => {
              focus = item.id
              list = undefined
              set("selected", item)
            },
          }))}
          actions={[
            {
              command: "dialog.automation.refresh",
              title: "refresh",
              selection: "none",
              bind: "ctrl+r",
              onTrigger: () => void refresh(),
            },
          ]}
          emptyView={empty("No automations yet.")}
          noMatchView={empty("No results found")}
        />
      }
    >
      {(item) => (
        <DialogSelect
          title={state.confirm ? `Delete ${item.name}?` : item.name}
          renderFilter={false}
          locked={state.busy}
          options={options(item)}
          focusTarget={state.confirm ? "cancel" : undefined}
          onCancel={back}
          footer={
            <box>
              <text fg={theme.text.muted} wrapMode="word">Target session: {item.sessionID}</text>
              <Show when={state.error}>
                <text fg={theme.text.feedback.error.base} wrapMode="word">{state.error}</text>
              </Show>
            </box>
          }
        />
      )}
    </Show>
  )
}
