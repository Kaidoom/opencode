import { createMemo, createSignal, For, onCleanup, Show, type JSX } from "solid-js"
import { createKeyed, usePlugin, type MountedSession } from "@opencode/plugin/gui"
import { Tooltip } from "@opencode/ui/tooltip"
import type definition from "./index"
import type { metrics } from "./index"
import { Inference, type Reading, type Slot } from "./contract"
import { activeSlots, observe, total, turn, type History } from "./turn"

type Metric = (typeof metrics)[number]

export default function Indicator(props: {
  endpoint: string
  session: MountedSession
  compact: boolean
  history: Map<string, History>
  historyKey: string
}) {
  const ctx = usePlugin<typeof definition>()
  const service = ctx.use(Inference)
  const settings = ctx.stores.preferences
  const visible = (key: Metric) => !settings.value.hidden.includes(key)

  const summary = createMemo(() => {
    const session = props.session
    const data = session.server.data.session

    return turn(data.message.list(session.id), data.get(session.id)?.time, data.status(session.id) === "running")
  })

  const running = createMemo(() => summary().running)
  const [clock, setClock] = createSignal(Date.now())
  const [reading, setReading] = createSignal<Reading>()
  const [last, setLast] = createSignal<History>(props.history.get(props.historyKey) ?? {})

  // Only the turn clock needs ticks between samples, including while tools are running.
  createKeyed(running, () => {
    setClock(Date.now())
    const timer = setInterval(() => setClock(Date.now()), 200)
    onCleanup(() => clearInterval(timer))
  })

  const mismatch = (value: Reading) =>
    settings.value.backend !== "auto" && value.backend && value.backend !== settings.value.backend

  createKeyed(service, (api) => {
    createKeyed(
      () => ({ running: running(), interval: settings.value.interval, backend: settings.value.backend }),
      (target) => {
        const controller = new AbortController()
        const signal = controller.signal
        let timer: ReturnType<typeof setTimeout>

        const poll = async () => {
          const value = await api
            .sample({ endpoint: props.endpoint, interval: target.interval, running: target.running }, { signal })
            .catch((): Reading => ({ status: "unavailable", delay: 5000, slots: [] }))

          if (signal.aborted || ctx.signal.aborted) return
          setReading(value)

          if (target.running && !mismatch(value)) {
            const next = observe(last(), summary(), value)
            setLast(next)
            props.history.set(props.historyKey, next)

            if (props.history.size > 64) props.history.delete(props.history.keys().next().value!)
          }

          timer = setTimeout(poll, value.delay)
        }

        onCleanup(() => {
          controller.abort()
          clearTimeout(timer)
        })
        void poll()
      },
      {
        equals: (a, b) => a.running === b.running && a.interval === b.interval && a.backend === b.backend,
      },
    )
  })

  const value = createMemo(() => {
    const live = reading()

    return service().status === "active" && live && !mismatch(live) ? live : undefined
  })

  const history = () => (last().start === summary().from ? last() : undefined)
  const timing = createMemo(() => summary().clock(running() ? clock() : Date.now()))
  const finished = () => !running() && summary().from !== undefined
  const live = createMemo(() => activeSlots(value()))
  const showing = () => running() && !summary().working && !!live().length
  const displayed = () => (finished() ? (history()?.sample ?? value()) : value())

  const phase = createMemo(() => {
    if (finished()) {
      const outcome = props.session.server.data.session.get(props.session.id)?.outcome

      if (outcome === "failed") return "failure"

      return outcome === "interrupted" ? "interrupted" : "done"
    }

    if (summary().working) return "working"

    if (reading() && mismatch(reading()!)) return "mismatch"
    const status = value()?.status

    if (!status || status === "unavailable") return "offline"

    if (status !== "online") return status

    if (!running()) return "idle"

    if (summary().reasoning && live().length === 1) return "reasoning"

    if (live().some((slot) => slot.phase === "decoding")) return "decoding"

    return live()[0]?.phase ?? "waiting"
  })

  const speed = () => (finished() ? timing().average : showing() ? total(live(), "rate") : undefined)
  const tokens = () => (showing() ? total(live(), "generated") : summary().tokens)
  const number = new Intl.NumberFormat()
  const count = (n?: number) => (n === undefined ? "–" : number.format(n))
  const rate = (n?: number) => ctx.t("perSecond", { value: n === undefined ? "–" : n.toFixed(1) })
  const seconds = (n?: number) => (n === undefined ? "–" : ctx.t("seconds", { value: n.toFixed(1) }))
  const percent = (n: number, d: number) => ((100 * n) / d).toFixed(1) + "%"

  const row = (label: string, content: string) => (
    <div class="flex items-center justify-between gap-4">
      <span>{label}</span>
      <span dir="auto" class="max-w-60 text-end wrap-anywhere tabular-nums">
        {content}
      </span>
    </div>
  )

  function details(slot: Slot) {
    const used = slot.used
    const capacity = slot.capacity
    const offered = slot.offered
    const accepted = slot.accepted
    const processed = slot.processed
    const prompt = slot.prompt

    return (
      <>
        {row(ctx.t("slot", { id: slot.id }), ctx.t(slot.phase))}
        {visible("model") && slot.model && row(ctx.t("model"), slot.model)}
        {visible("rate") &&
          slot.rate !== undefined &&
          row(ctx.t("rate"), (displayed()?.backend === "llama.cpp" ? "≈ " : "") + rate(slot.rate))}
        {visible("average") && slot.average !== undefined && row(ctx.t("sampleAverage"), "≈ " + rate(slot.average))}
        {visible("tokens") && slot.generated !== undefined && row(ctx.t("tokens"), count(slot.generated))}
        {visible("ttft") && slot.ttft !== undefined && row(ctx.t("ttft"), seconds(slot.ttft))}
        {visible("prompt") &&
          processed !== undefined &&
          row(
            ctx.t("prompt"),
            [
              prompt
                ? count(processed) + " / " + count(prompt) + " (" + percent(processed, prompt) + ")"
                : count(processed),
              slot.cached ? ctx.t("cached", { value: count(slot.cached) }) : "",
              slot.promptRate !== undefined ? "≈ " + rate(slot.promptRate) : "",
            ]
              .filter(Boolean)
              .join(" · "),
          )}
        {visible("context") &&
          used !== undefined &&
          !!capacity &&
          row(ctx.t("context"), count(used) + " / " + count(capacity) + " (" + percent(used, capacity) + ")")}
        {visible("drafts") &&
          !!offered &&
          accepted !== undefined &&
          accepted <= offered &&
          row(ctx.t("drafts"), count(accepted) + " / " + count(offered) + " (≈ " + percent(accepted, offered) + ")")}
      </>
    )
  }

  const tooltip = () => (
    <div class="flex flex-col gap-1 max-w-[25rem] text-12-regular">
      <strong>{ctx.t("turn")}</strong>
      {visible("elapsed") && row(ctx.t("elapsed"), seconds(timing().elapsed))}
      {visible("tokens") && row(ctx.t("tokens"), count(summary().tokens))}
      {visible("ttft") && summary().first !== undefined && row(ctx.t("ttft"), "≈ " + seconds(summary().first))}
      {visible("generation") &&
        timing().generation !== undefined &&
        row(ctx.t("generation"), "≈ " + seconds(timing().generation))}
      {visible("tools") && row(ctx.t("tools"), "≈ " + seconds(timing().tools))}
      {visible("average") && timing().average !== undefined && row(ctx.t("average"), "≈ " + rate(timing().average))}
      <strong class="mt-1">{ctx.t(finished() && history()?.sample ? "observed" : "server")}</strong>
      {row(ctx.t("backend"), displayed()?.backend ?? "–")}
      {visible("peak") && history()?.peak !== undefined && row(ctx.t("peak"), "≈ " + rate(history()?.peak))}
      <For each={activeSlots(displayed())}>{details}</For>
      <Show when={!activeSlots(displayed()).length && visible("model") && displayed()?.slots[0]?.model}>
        {(model) => row(ctx.t("model"), model())}
      </Show>
      <span class="mt-1">{ctx.t("shared")}</span>
      <span>{ctx.t("derived")}</span>
    </div>
  )

  const field = (metric: Metric, width: number, text: () => JSX.Element) => (
    <Show when={visible(metric)}>
      <span
        class="block truncate text-center border-s border-v2-border-border-base first:border-s-0"
        classList={{ "odd:border-s-0": props.compact }}
        style={{ width: width + "ch" }}
      >
        {text()}
      </span>
    </Show>
  )

  return (
    <Tooltip value={tooltip()} placement="bottom-end">
      <button
        type="button"
        aria-label={ctx.t("settings")}
        onClick={() => ctx.layout.settings("inference")}
        data-component="inference-telemetry"
        data-compact={props.compact || undefined}
        class="h-8 items-center rounded-md text-12-regular tabular-nums hover:text-v2-text-text-base [-webkit-app-region:no-drag]"
        classList={{
          "inline-flex": !props.compact,
          "grid grid-cols-[repeat(2,max-content)] justify-items-center": props.compact,
          "text-v2-text-text-muted": !running(),
          "text-v2-text-text-base": running(),
        }}
        dir="ltr"
      >
        {field("state", 19, () => (showing() ? ctx.t("server") + " · " + ctx.t(phase()) : ctx.t(phase())))}
        <Show when={showing() && !visible("state") && (visible("rate") || visible("tokens"))}>
          <span class="px-1">{ctx.t("server")}</span>
        </Show>
        {field(
          "rate",
          15,
          () => (speed() !== undefined && (finished() || value()?.backend === "llama.cpp") ? "≈ " : "") + rate(speed()),
        )}
        {field("tokens", 14, () => ctx.plural("tokenCount", tokens() ?? 0, { value: count(tokens()) }))}
        {field("elapsed", 8, () => seconds(timing().elapsed))}
      </button>
    </Tooltip>
  )
}
