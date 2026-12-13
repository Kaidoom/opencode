import { For, createSignal } from "solid-js"
import { usePlugin } from "@opencode/plugin/gui"
import { Select } from "@opencode/ui/select"
import { TextInput } from "@opencode/ui/text-input"
import type definition from "./index"
import { metrics } from "./index"
import { slotsURL } from "./endpoint"

export default function Preferences() {
  const ctx = usePlugin<typeof definition>()
  const ui = ctx.ui
  const store = ctx.stores.preferences
  const [draft, setDraft] = createSignal(store.value.endpoint)
  const invalid = () => !!draft().trim() && !slotsURL(draft().trim(), true)

  const save = () => {
    if (!invalid())
      store.update((next) => {
        next.endpoint = draft().trim()
      })
  }

  return (
    <ui.SettingsLayout title={ctx.t("title")} description={ctx.t("description")}>
      <ui.SettingsSection title={ctx.t("title")}>
        <ui.SettingsRow title={ctx.t("enable")} description={ctx.t("local")}>
          <ui.Switch
            label={ctx.t("enable")}
            hideLabel
            checked={store.value.enabled}
            onChange={(checked) =>
              store.update((next) => {
                next.enabled = checked
              })
            }
          />
        </ui.SettingsRow>
        <ui.SettingsRow title={ctx.t("backend")}>
          <Select
            options={["auto", "llama.cpp", "Basalt"] as const}
            current={store.value.backend}
            label={(value) => (value === "auto" ? ctx.t("auto") : value)}
            onSelect={(value) =>
              value &&
              store.update((next) => {
                next.backend = value
              })
            }
          />
        </ui.SettingsRow>
        <ui.SettingsRow title={ctx.t("interval")}>
          <Select
            options={[250, 500, 1000, 2000, 5000]}
            current={store.value.interval}
            label={(value) => ctx.t("milliseconds", { value })}
            onSelect={(value) =>
              value &&
              store.update((next) => {
                next.interval = value
              })
            }
          />
        </ui.SettingsRow>
        <ui.SettingsRow title={ctx.t("endpoint")} description={ctx.t(invalid() ? "invalid" : "override")}>
          <TextInput
            type="url"
            class="w-60"
            aria-label={ctx.t("endpoint")}
            placeholder={ctx.t("detect")}
            value={draft()}
            invalid={invalid()}
            onInput={(event) => setDraft(event.currentTarget.value)}
            onBlur={save}
            onKeyDown={(event) => {
              if (event.key === "Enter") save()
            }}
          />
        </ui.SettingsRow>
      </ui.SettingsSection>
      <ui.SettingsSection title={ctx.t("visibility")}>
        <For each={metrics}>
          {(key) => (
            <ui.SettingsRow title={ctx.t(key)}>
              <ui.Switch
                label={ctx.t(key)}
                hideLabel
                checked={!store.value.hidden.includes(key)}
                onChange={(visible) =>
                  store.update((next) => {
                    next.hidden = visible ? next.hidden.filter((id) => id !== key) : [...next.hidden, key]
                  })
                }
              />
            </ui.SettingsRow>
          )}
        </For>
      </ui.SettingsSection>
    </ui.SettingsLayout>
  )
}
