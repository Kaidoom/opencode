import { Option, Schema } from "effect"
import type { Reading } from "./contract"
import { slotsURL } from "./endpoint"
import { sample, type Sample } from "./slots"

type Request = { endpoint: string; interval: number; running: boolean }

type Snapshot = { value: Sample; at: number; failures: number; model?: string; checked?: number }

type Flight = { controller: AbortController; result: Promise<Snapshot>; users: number }

const models = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      data: Schema.Array(Schema.Struct({ id: Schema.String })),
    }),
  ),
)

async function readText(url: string, signal: AbortSignal) {
  const response = await fetch(url, { redirect: "error", credentials: "omit", signal, cache: "no-store" })

  if (!response.ok || !response.body) {
    await response.body?.cancel()

    return
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ""

  for (;;) {
    const { done, value } = await reader.read()

    if (done) return text + decoder.decode()
    text += decoder.decode(value, { stream: true })

    if (text.length > 1024 * 1024) {
      await reader.cancel()

      return
    }
  }
}

async function inspect(endpoint: string, signal: AbortSignal, previous?: Snapshot): Promise<Snapshot> {
  const value = await readText(endpoint, AbortSignal.any([signal, AbortSignal.timeout(3000)]))
    .then((text) => text && sample(text, performance.now(), previous?.value))
    .catch(() => undefined)

  const at = performance.now()

  if (!value)
    return {
      value: { status: "unavailable", slots: [], counters: new Map() },
      at,
      failures: (previous?.failures ?? 0) + 1,
    }

  if (value.status !== "online") return { value, at, failures: (previous?.failures ?? 0) + 1 }
  const active = value.slots.find((slot) => slot.phase !== "idle")
  const same = previous?.value.backend === value.backend
  const last = same ? previous : undefined

  if (active?.model) return { value, at, failures: 0 }

  // A single advertised model identifies a server that omits the model from its slots.
  if (!last?.checked || at - last.checked > 15000 || (active && !last.value.counters.size)) {
    const url = endpoint.slice(0, -"/slots".length) + "/v1/models"
    const body = await readText(url, AbortSignal.any([signal, AbortSignal.timeout(1000)])).catch(() => undefined)
    const list = body && Option.getOrUndefined(models(body))
    const model = list && list.data.length === 1 ? list.data[0].id : undefined

    if (list && !list.data.length && !active)
      return { value: { status: "unloaded", slots: [], counters: new Map() }, at, failures: 0 }

    if (last?.model && model && model !== last.model) {
      const slots = value.slots.map((slot) => ({ ...slot, rate: undefined, promptRate: undefined, average: undefined }))
      value.counters.clear()

      return { value: { ...value, slots }, at, failures: 0, model, checked: at }
    }

    return { value, at, failures: 0, model, checked: at }
  }

  return { value, at, failures: 0, model: last.model, checked: last.checked }
}

function interval(input: Request, snapshot: Snapshot) {
  const period = Math.max(200, Math.min(5000, input.interval))

  if (snapshot.failures) return Math.max(period, Math.min(30000, 1000 * 2 ** Math.min(5, snapshot.failures - 1)))

  return input.running || snapshot.value.slots.some((slot) => slot.phase !== "idle") ? period : Math.max(4000, period)
}

// One in-flight read and one sanitized snapshot per endpoint, shared by all desktop windows.
export function createReader() {
  const cache = new Map<string, Snapshot>()
  const flights = new Map<string, Flight>()

  const read = async (input: Request, signal: AbortSignal): Promise<Reading> => {
    const key = slotsURL(input.endpoint, true)

    if (!key || key !== input.endpoint) return { status: "unsupported", slots: [], delay: 30000 }
    signal.throwIfAborted()
    const now = performance.now()
    cache.forEach((entry, url) => {
      if (now - entry.at > 60000) cache.delete(url)
    })

    const previous = cache.get(key)
    let snapshot: Snapshot

    if (previous && now - previous.at < interval(input, previous)) snapshot = previous
    else {
      const pending = flights.get(key)
      const controller = pending?.controller ?? new AbortController()

      const flight = pending ?? {
        controller,
        users: 0,
        result: inspect(key, controller.signal, previous)
          .then((next) => {
            if (!controller.signal.aborted) cache.set(key, next)

            return next
          })
          .finally(() => {
            if (flights.get(key)?.controller === controller) flights.delete(key)
          }),
      }

      flights.set(key, flight)
      flight.users++

      const cancel = () => {
        if (--flight.users !== 0) return
        flights.delete(key)
        controller.abort()
      }

      signal.addEventListener("abort", cancel, { once: true })

      try {
        snapshot = await flight.result
        signal.throwIfAborted()
      } finally {
        signal.removeEventListener("abort", cancel)
      }
    }

    const { value, model, at } = snapshot
    const delay = Math.max(1, Math.ceil(at + interval(input, snapshot) - performance.now()))

    return {
      status: value.status,
      backend: value.backend,
      slots: value.slots.map((slot) => ({ ...slot, model: slot.model ?? model })),
      delay,
    }
  }

  return {
    read,
    dispose() {
      flights.forEach((flight) => flight.controller.abort())
      flights.clear()
      cache.clear()
    },
  }
}
