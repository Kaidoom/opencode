import { expect, test } from "bun:test"
import { sample } from "./slots"
import { activeSlots, total } from "./turn"
import { endpoint, slotsURL } from "./endpoint"

const llama = { id: 0, is_processing: true, id_task: 32, n_ctx: 2048, n_prompt_tokens: 227, n_prompt_tokens_cache: 0 }

const basalt = {
  id: 0,
  n_ctx: 131076,
  is_processing: true,
  model: "test",
  state: "decoding",
  tok_s: 107.8,
  generated: 210,
  prompt_tokens: 72,
  prefill_done: 72,
  prompt_ms: 235.7,
  reused: 0,
  ttft_s: 0.29,
  ctx_used: 282,
  drafts_offered: 116,
  drafts_accepted: 100,
  started: 1797137068.95,
  accept_pos: [0.8],
  accept_hist: [null, 1],
  hit: null,
  draft_len: 2.77,
}

test("Basalt reads the live rate directly and never carries the last request's draft or context counts into idle", () => {
  const read = sample(JSON.stringify([basalt]), 0)
  expect(read.backend).toBe("Basalt")
  expect(read.slots[0]).toMatchObject({
    phase: "decoding",
    generated: 210,
    rate: 107.8,
    ttft: 0.29,
    used: 282,
    capacity: 131076,
    accepted: 100,
    offered: 116,
  })
  expect(read.slots[0].promptRate).toBeCloseTo(305.47, 1)
  const later = sample(JSON.stringify([{ ...basalt, generated: 260 }]), 500, read)

  expect(later.slots[0]).toMatchObject({ rate: 107.8, average: 100 })
  expect(
    sample(JSON.stringify([{ ...basalt, generated: 300, started: 123 }]), 1000, later).slots[0].average,
  ).toBeUndefined()
  const idle = sample(JSON.stringify([{ ...basalt, is_processing: false, state: "idle", generated: 0 }]), 500, read)
  expect(idle.slots[0].phase).toBe("idle")
  expect(idle.slots[0].offered).toBeUndefined()
  expect(idle.slots[0].used).toBeUndefined()
  expect(idle.counters.size).toBe(0)
})

test("Basalt reports partial prefill, reused tokens and an absent first-token time", () => {
  const result = sample(
    JSON.stringify({
      slots: [
        {
          ...basalt,
          generated: 0,
          tok_s: 0,
          state: "prefill",
          ttft_s: null,
          prefill_done: 55,
          reused: 40,
          prompt_ms: 100,
          drafts_accepted: null,
          drafts_offered: null,
        },
      ],
    }),
    0,
  )

  expect(result.slots[0]).toMatchObject({ phase: "prefill", processed: 55, prompt: 72, promptRate: 150, cached: 40 })
  expect(result.slots[0].ttft).toBeUndefined()
})

test("llama.cpp rates use monotonic counter deltas across both next_token layouts, excluding prefill", () => {
  const read = (at: number, generated: number, processed: number, previous?: ReturnType<typeof sample>) =>
    sample(
      JSON.stringify([
        {
          ...llama,
          next_token: at % 1000 ? [{ n_decoded: generated }] : { n_decoded: generated },
          n_prompt_tokens_processed: processed,
          prompt: "private-input",
          generated: "private-output",
        },
      ]),
      at,
      previous,
    )

  const prefill = read(0, 0, 10)
  const progress = read(500, 0, 110, prefill)
  const first = read(1000, 5, 227, progress)
  const next = read(1500, 11, 227, first)

  expect(progress.slots[0]).toMatchObject({ phase: "prefill", promptRate: 200 })
  expect(first.slots[0].rate).toBeUndefined()
  expect(next.slots[0]).toMatchObject({ generated: 11, rate: 12, average: 12 })
  expect(read(2000, 11, 227, next).slots[0].rate).toBe(0)
  expect(JSON.stringify([next.slots, [...next.counters]])).not.toContain("private-")
})

test("a llama.cpp prompt batch reported with the first decoded tokens uses the whole observed prefill window", () => {
  const read = (at: number, n_decoded: number, previous?: ReturnType<typeof sample>) =>
    sample(
      JSON.stringify([{ ...llama, n_prompt_tokens_processed: n_decoded ? 227 : 0, next_token: [{ n_decoded }] }]),
      at,
      previous,
    )

  const initial = read(0, 0)
  const pending = read(1500, 0, initial)
  const first = read(1992, 3, pending)
  const later = read(2500, 9, first)

  expect(pending.slots[0].promptRate).toBeUndefined()
  expect(first.slots[0].promptRate).toBeCloseTo(113.96, 2)
  expect(later.slots[0].promptRate).toBe(first.slots[0].promptRate)
  expect(first.slots[0].rate).toBeUndefined()
})

test("a task change, model change, restart, backend switch or counter reset breaks the baseline", () => {
  const before = sample(JSON.stringify([{ ...llama, next_token: { n_decoded: 15 } }]), 0)
  const current = { ...llama, next_token: { n_decoded: 25 } }

  for (const change of [{ id_task: 33 }, { model: "new" }, { next_token: { n_decoded: 4 } }]) {
    expect(sample(JSON.stringify([{ ...current, ...change }]), 500, before).slots[0].rate).toBeUndefined()
  }

  for (const other of [[basalt], [], [{ ...llama, is_processing: false }], { error: "unloaded" }]) {
    const middle = sample(JSON.stringify(other), 500, before)

    expect(sample(JSON.stringify([current]), 1000, middle).slots[0].rate).toBeUndefined()
  }

  expect(sample("[]", 1).status).toBe("unloaded")
  expect(sample("not-json", 1).status).toBe("unsupported")
})

test("slot ids survive reordering, idle slots cannot affect live server totals", () => {
  const rows = (values: number[]) =>
    values.map((n, id) => ({ ...llama, id, next_token: [{ n_decoded: n }], is_processing: id !== 2 }))

  const before = sample(JSON.stringify(rows([1, 10, 600])), 500)
  const after = sample(JSON.stringify(rows([6, 12, 700]).reverse()), 1000, before)
  const slots = activeSlots({ ...after, delay: 500 })

  expect(slots.map((slot) => slot.rate)).toEqual([4, 10])
  expect(total(slots, "rate")).toBe(14)
  expect(total(slots, "generated")).toBe(18)
})

test("automatic endpoints use only the selected local provider, with a private LAN address by explicit override only", () => {
  const entries = [
    {
      type: "document",
      info: { providers: { custom: { settings: { baseURL: "http://127.0.0.2:4001/engine/v1/", apiKey: "secret" } } } },
    },
  ] as const

  const model = { providerID: "custom", id: "any" }

  expect(endpoint(entries, model, "")).toBe("http://127.0.0.2:4001/engine/slots")
  const configured = [...entries, { type: "document", info: { model: "custom/any" } }] as const

  expect(endpoint(configured, undefined, "")).toBe("http://127.0.0.2:4001/engine/slots")
  expect(endpoint(configured, { ...model, providerID: "cloud" }, "")).toBeUndefined()
  expect(endpoint(entries, { ...model, providerID: "other" }, "")).toBeUndefined()
  expect(endpoint(entries, model, "http://192.168.2.3:9010/slots")).toBe("http://192.168.2.3:9010/slots")
  expect(slotsURL("http://[::1]:9331/v1")).toBe("http://[::1]:9331/slots")
  expect(slotsURL("http://192.168.2.3:9010/slots")).toBeUndefined()

  for (const url of [
    "https://api.openai.com/v1",
    "http://localhost.example.org/",
    "file:///tmp",
    "http://foo@localhost/v1",
    "http://127.0.0.1/?key=x",
    "http://169.254.169.254/",
  ]) {
    expect(slotsURL(url, true)).toBeUndefined()
  }
})
