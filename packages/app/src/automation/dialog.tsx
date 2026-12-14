import { Button } from "@opencode/ui/button"
import { Dialog, DialogBody, DialogHeader, DialogTitle, DialogFooter } from "@opencode/ui/dialog"
import { Loader } from "@opencode/ui/loader"
import { For, Show, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"
import { formatServerError } from "@/runtime/server/errors"

export function DialogAutomation() {
  const sdk = useServerSDK()
  const language = useLanguage()
  const api = sdk.api.experimental.automation
  type Items = Awaited<ReturnType<typeof api.list>>
  const [state, set] = createStore({ items: [] as Items, busy: false, error: "", confirm: "" })
  const refresh = async (action?: () => Promise<unknown>) => {
    if (state.busy) return
    set({ busy: true, error: "", confirm: "" })
    if (action) {
      try {
        await action()
      } catch (error) {
        set({ busy: false, error: formatServerError(error, language.t) })
        return
      }
    }
    try {
      set("items", await api.list({}))
    } catch (error) {
      const message = formatServerError(error, language.t)
      set({
        error: action ? language.t("automation.refreshAfterActionFailed", { message }) : message,
        items: [],
      })
    } finally {
      set("busy", false)
    }
  }
  const trigger = (item: Items[number]) => {
    const t = item.trigger
    switch (t.type) {
      case "event": return language.t("automation.event", { server: t.server, event: t.event })
      case "in": return language.t("automation.in", { value: t.in })
      case "every": return language.t("automation.every", { value: t.every })
      case "at": return language.t("automation.at", { value: `${t.at} (${item.tz})` })
      case "cron": return language.t("automation.cron", { value: `${t.cron} (${item.tz})` })
    }
  }
  onMount(() => void refresh())
  return (
    <Dialog size="large">
      <DialogHeader><DialogTitle>{language.t("automation.title")}</DialogTitle></DialogHeader>
      <DialogBody data-scrollable class="min-h-0 overflow-y-auto flex flex-col gap-4">
        <Show when={state.busy}><div role="status" class="flex items-center gap-2"><Loader />{language.t("common.loading")}</div></Show>
        <Show when={state.error}><p role="alert" dir="auto">{state.error}</p></Show>
        <Show when={!state.busy && !state.error && !state.items.length}><p>{language.t("automation.empty")}</p></Show>
        <For each={state.items}>{(item) => {
          const input = { automationID: item.id }
          return <section class="flex flex-col gap-2 break-words">
            <h3 class="font-medium"><bdi>{item.name}</bdi></h3>
            <dl class="grid grid-cols-[auto_1fr] gap-x-3">
              <dt>{language.t("automation.session")}</dt><dd class="min-w-0"><bdi dir="ltr">{item.sessionID}</bdi></dd>
              <dt>{language.t("automation.trigger")}</dt><dd><bdi>{trigger(item)}</bdi></dd>
              <dt>{language.t("automation.status")}</dt><dd>{language.t(`automation.${item.status}`)}</dd>
              <dt>{language.t("automation.next")}</dt><dd>{item.nextDueAt === undefined ? language.t("automation.none") : new Date(item.nextDueAt).toLocaleString()}</dd>
            </dl>
            <div class="flex flex-wrap gap-2">
              <Show when={item.status === "active" && item.trigger.type !== "event"}><Button disabled={state.busy} onClick={() => refresh(() => api.run(input))}>{language.t("automation.run")}</Button></Show>
              <Show when={item.status === "active"}><Button disabled={state.busy} onClick={() => refresh(() => api.pause(input))}>{language.t("automation.pause")}</Button></Show>
              <Show when={item.status === "paused"}><Button disabled={state.busy} onClick={() => refresh(() => api.resume(input))}>{language.t("automation.resume")}</Button></Show>
              <Show when={state.confirm === item.id} fallback={<Button variant="ghost" disabled={state.busy} onClick={() => set("confirm", item.id)}>{language.t("common.delete")}</Button>}>
                <Button onClick={() => set("confirm", "")}>{language.t("common.cancel")}</Button>
                <Button onClick={() => refresh(() => api.delete(input))}>{language.t("automation.confirm")}</Button>
              </Show>
            </div>
          </section>
        }}</For>
      </DialogBody>
      <DialogFooter><Button disabled={state.busy} onClick={() => refresh()}>{language.t("automation.refresh")}</Button></DialogFooter>
    </Dialog>
  )
}
