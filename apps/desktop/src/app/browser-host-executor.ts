/**
 * BrowserHost executor (фаза 1b): the renderer-side end of main's delegation.
 * Main owns the registry, queue and verdicts; when an action's turn comes it
 * is delivered here and executed by the SAME legacy engine the gateway event
 * handler used to call directly (preview-act). One change at a time: this is
 * the transport swap — the engine itself is untouched until phase 2 (CDP).
 *
 * Installed once from main.tsx; a no-op when the preload bridge is absent
 * (unit tests, older preload during a rolling update).
 */

/** Same lazy-load discipline as the gateway bridge (see gateway-event.ts):
 *  the engine chunk stays off the boot path. Фаза 5.2-3: принимает tabId —
 *  исполнение идёт в КОНКРЕТНУЮ вкладку (фоновые вкладки живы), undefined =
 *  прежняя семантика «активная вкладка» (все действия без явной цели). */
function loadPreviewEngine(): Promise<(tabId: string | undefined, action: Record<string, unknown>) => Promise<Record<string, unknown>>> {
  return import('@/app/chat/right-rail/preview-act').then(mod => mod.actOnPreviewTab as never)
}

let installed = false

export function installBrowserHostExecutor(): void {
  const bridge = window.hermesDesktop?.browserHost

  if (!bridge || installed) {
    return
  }

  installed = true

  bridge.onExecute(async request => {
    let result: Record<string, unknown> | null = null
    let error: string | undefined

    try {
      const run = await loadPreviewEngine()
      result = await run(typeof request.tabId === 'string' ? request.tabId : undefined, request.payload)
    } catch (e) {
      error = String((e as Error)?.message ?? e)
    }

    try {
      await window.hermesDesktop?.browserHost?.actResult({ actionId: request.actionId, result, error })
    } catch {
      // The action's 20 s budget in main is the backstop for a lost answer.
    }
  })
}
