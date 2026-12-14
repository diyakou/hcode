import { createMemo, type Accessor } from "solid-js"
import type { SessionInfo } from "@opencode/client/promise"
import { useGlobal } from "@/runtime/server/runtime"
import { sessionPermissionRequest, sessionFormRequest } from "@/session/requests/session-request-tree"
import type { ServerConnection } from "@/runtime/server/registry"
import { projectSettingsKey, useSettings } from "@/settings/model"

type ServerData = ReturnType<ReturnType<typeof useGlobal>["ensureServerCtx"]>["data"]

// Without a server (no session in view) the session reads as idle and read.
export function useSessionTabAvatarState(
  server: Accessor<ServerConnection.Key | undefined>,
  sessionId: Accessor<string>,
  root?: Accessor<boolean>,
  snapshot?: Accessor<SessionInfo | undefined>,
) {
  const global = useGlobal()
  const settings = useSettings()
  const serverCtx = createMemo(() => {
    const key = server()

    return key ? global.serverCtx(key) : undefined
  })

  const requests = createMemo(() => {
    const ctx = serverCtx()

    if (!ctx) return { permission: false, form: false }

    const project = projectSettingsKey(ctx.sdk.scope, ctx.data.session.get(sessionId())?.projectID)

    return sessionRequests(ctx.data, sessionId(), settings.permissions.autoApproves(project))
  })

  const needsAttention = createMemo(() => requests().permission || requests().form)

  const unread = createMemo(
    () => needsAttention() || (serverCtx()?.notification.session.unread(sessionId(), snapshot?.()) ?? false),
  )

  const loading = createMemo(() => {
    const data = serverCtx()?.data

    if (!data) return false

    if (needsAttention()) return false

    const id = sessionId()

    if (sessionBusy(data, id)) return true

    return !!root?.() && data.session.family(id).some((child) => child !== id && sessionBusy(data, child))
  })

  return { unread, loading, attention: needsAttention }
}

// The request tree restricts the indexed family to this session and its descendants.
export function sessionRequests(data: ServerData, sessionId: string, autoApprove: boolean) {
  const sessions = [...new Set([sessionId, ...data.session.family(sessionId)])].flatMap((id) => {
    const info = data.session.get(id)

    return info ? [info] : []
  })

  return {
    permission: !autoApprove && !!sessionPermissionRequest(sessions, data.session.permission.list, sessionId),
    form: !!sessionFormRequest(sessions, data.session.form.list, sessionId),
  }
}

// Like the TUI, work waiting in the inbox counts as busy; parked synthetic context does not.
export function sessionBusy(data: ServerData, sessionId: string) {
  return (
    data.session.status(sessionId) === "running" ||
    data.session.pending.list(sessionId).some((item) => item.type !== "synthetic")
  )
}
