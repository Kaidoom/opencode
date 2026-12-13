import { lazy, onCleanup, Show, Suspense } from "solid-js"
import { SettingsPage, Slot, type Plugin } from "@opencode/plugin/gui"
import { onIdle } from "@opencode/plugin/gui/builtin"
import type definition from "./index"
import type { History } from "./turn"
import { endpoint } from "./endpoint"

const setup: Plugin.Setup<typeof definition> = (ctx) => {
  if (!ctx.desktop) return
  const Settings = lazy(() => import("./settings"))
  const Indicator = lazy(() => import("./indicator"))
  const preferences = ctx.stores.preferences
  const history = new Map<string, History>()

  onCleanup(onIdle(() => void Indicator.preload()))
  onCleanup(onIdle(() => void Settings.preload()))

  ctx.add(SettingsPage, {
    id: "inference",
    icon: "speed-test",
    get title() {
      return ctx.t("title")
    },
    get entries() {
      return [{ id: "inference", title: ctx.t("enable"), keywords: "llama.cpp basalt slots tokens per second" }]
    },
    render: () => (
      <Suspense>
        <Settings />
      </Suspense>
    ),
  })

  ctx.add(Slot, {
    at: "session.header",
    order: 9,
    render(input) {
      const target = () => {
        const session = input.session

        if (!input.active || !preferences.value.enabled || !session.server.local) return
        const data = session.server.data
        const model = data.session.get(session.id)?.model
        const entries = data.location.config.list({ directory: session.directory })

        return endpoint(entries, model, preferences.value.endpoint)
      }

      return (
        <Show when={target()} keyed>
          {(url) => (
            <Suspense>
              <Show when={input.session.key} keyed>
                {(key) => (
                  <Indicator
                    endpoint={url}
                    session={input.session}
                    compact={input.compact}
                    history={history}
                    historyKey={key + "\n" + url}
                  />
                )}
              </Show>
            </Suspense>
          )}
        </Show>
      )
    },
  })
}

export default setup
