import { Option, Predicate, Schema } from "effect"
import type { Reading, Slot } from "./contract"

const count = Schema.optional(Schema.NullOr(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))))

const next = Schema.Struct({ n_decoded: count })

const row = Schema.Struct({
  id: Schema.Finite,
  is_processing: Schema.Boolean,
  n_ctx: count,
  model: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.optional(Schema.String),
  id_task: Schema.optional(Schema.NullOr(Schema.Union([Schema.Number, Schema.String]))),
  speculative: Schema.optional(Schema.Boolean),
  n_prompt_tokens: count,
  n_prompt_tokens_processed: count,
  n_prompt_tokens_cache: count,
  next_token: Schema.optional(Schema.NullOr(Schema.Union([next, Schema.Array(next)]))),
  tok_s: count,
  // Debug llama.cpp builds also send a field named generated, containing text.
  generated: Schema.optional(Schema.Union([Schema.Finite, Schema.String, Schema.Null])),
  prompt_tokens: count,
  prefill_done: count,
  prompt_ms: count,
  ttft_s: count,
  ctx_used: count,
  drafts_offered: count,
  drafts_accepted: count,
  reused: count,
  started: count,
})

type Row = typeof row.Type

type Counter = {
  task?: string | number
  generated?: number
  processed?: number
  promptRate?: number
  model?: string
  at: number
  first?: { generated: number; at: number }
  prefill?: { processed: number; at: number }
}

export type Sample = Omit<Reading, "delay"> & { counters: Map<number, Counter> }

const rows = Schema.Array(row)

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Union([rows, Schema.Struct({ slots: rows })])))

function basalt(item: Row, generated: number | undefined): Slot {
  const processed = item.prefill_done ?? undefined
  const cached = item.reused ?? undefined
  const read = processed === undefined ? undefined : Math.max(0, processed - (cached ?? 0))

  return {
    id: item.id,
    phase: item.state === "preempted" ? "preempted" : item.state === "decoding" || generated ? "decoding" : "prefill",
    model: item.model ?? undefined,
    generated,
    rate: item.tok_s ?? undefined,
    used: item.ctx_used ?? undefined,
    capacity: item.n_ctx ?? undefined,
    prompt: item.prompt_tokens ?? undefined,
    processed,
    cached,
    promptRate: item.prompt_ms && read !== undefined ? (1000 * read) / item.prompt_ms : undefined,
    ttft: item.ttft_s ?? undefined,
    offered: item.drafts_offered ?? undefined,
    accepted: item.drafts_accepted ?? undefined,
  }
}

function decoded(item: Row, backend: Sample["backend"]) {
  if (backend === "Basalt")
    return Predicate.isNumber(item.generated) && item.generated >= 0 ? item.generated : undefined
  const token = item.next_token

  return (
    (Array.isArray(token) ? token[0]?.n_decoded : token && "n_decoded" in token ? token.n_decoded : undefined) ??
    undefined
  )
}

function llama(item: Row, generated: number | undefined, previous: Counter | undefined, at: number): Slot {
  const processed = item.n_prompt_tokens_processed ?? undefined
  const first = previous?.prefill

  // A whole prompt batch can land with the first decoded token. Include that last update, then freeze the rate.
  const promptRate =
    first && processed !== undefined && processed > (previous?.processed ?? 0)
      ? (1000 * (processed - first.processed)) / (at - first.at)
      : previous?.promptRate

  // n_prompt_tokens grows during decode. It is the slot's current token buffer, not the original input length.
  return {
    id: item.id,
    phase: generated ? "decoding" : "prefill",
    model: item.model ?? undefined,
    generated,
    rate: generated && previous?.generated ? (1000 * (generated - previous.generated)) / (at - previous.at) : undefined,
    used: item.n_prompt_tokens ?? undefined,
    capacity: item.n_ctx ?? undefined,
    processed,
    cached: item.n_prompt_tokens_cache ?? undefined,
    promptRate,
  }
}

// Project the wire response to numeric measurements before caching anything or crossing IPC.
export function sample(text: string, at: number, previous?: Sample): Sample {
  const result = Option.getOrUndefined(decode(text))
  const counters = new Map<number, Counter>()

  if (!result) return { status: "unsupported", slots: [], counters }
  const items = "slots" in result ? result.slots : result

  if (!items.length) return { status: "unloaded", slots: [], counters }

  if (new Set(items.map((slot) => slot.id)).size !== items.length) return { status: "unsupported", slots: [], counters }

  const backend = items.some((slot) => slot.tok_s != null || slot.prefill_done != null || slot.ctx_used != null)
    ? "Basalt"
    : "llama.cpp"

  if (backend === "llama.cpp" && !items.some((slot) => slot.n_ctx != null || slot.id_task != null || slot.next_token))
    return { status: "unsupported", slots: [], counters }

  const slots = items.map((item): Slot => {
    if (!item.is_processing)
      return { id: item.id, phase: "idle", model: item.model ?? undefined, capacity: item.n_ctx ?? undefined }
    const last = previous?.backend === backend ? previous.counters.get(item.id) : undefined
    const task = item.id_task ?? item.started ?? undefined
    const generated = decoded(item, backend)
    const processed = item.n_prompt_tokens_processed ?? item.prefill_done ?? undefined

    const continuous =
      last &&
      at > last.at &&
      task === last.task &&
      (item.model ?? undefined) === last.model &&
      (generated ?? 0) >= (last.generated ?? 0) &&
      (processed ?? 0) >= (last.processed ?? 0)

    const prior = continuous ? last : undefined
    const slot = backend === "Basalt" ? basalt(item, generated) : llama(item, generated, prior, at)
    const first = slot.phase === "decoding" && generated ? (prior?.first ?? { generated, at }) : undefined

    const prefill =
      slot.phase === "prefill" && processed !== undefined ? (prior?.prefill ?? { processed, at }) : undefined

    counters.set(item.id, {
      task,
      first,
      prefill,
      generated: slot.generated,
      processed: slot.processed,
      promptRate: slot.promptRate,
      model: slot.model,
      at,
    })

    if (!first || first.at === at || !generated) return slot

    return { ...slot, average: (1000 * (generated - first.generated)) / (at - first.at) }
  })

  return { status: "online", backend, slots, counters }
}
