import { Schema } from "effect"
import { Ipc } from "@opencode/plugin/gui"

export const Backend = Schema.Literals(["auto", "llama.cpp", "Basalt"])

export type Backend = typeof Backend.Type

const metric = Schema.optional(Schema.Finite)

export const Slot = Schema.Struct({
  id: Schema.Number,
  phase: Schema.Literals(["idle", "prefill", "decoding", "preempted"]),
  model: Schema.optional(Schema.String),
  generated: metric,
  rate: metric,
  average: metric,
  used: metric,
  capacity: metric,
  prompt: metric,
  processed: metric,
  cached: metric,
  promptRate: metric,
  ttft: metric,
  offered: metric,
  accepted: metric,
})

export type Slot = typeof Slot.Type

export const Reading = Schema.Struct({
  backend: Schema.optional(Schema.Literals(["llama.cpp", "Basalt"])),
  status: Schema.Literals(["online", "unavailable", "unloaded", "unsupported"]),
  slots: Schema.Array(Slot),
  delay: Schema.Number,
})

export type Reading = typeof Reading.Type

export const Inference = Ipc.define({
  id: "inference",
  methods: {
    sample: {
      input: Schema.Struct({ endpoint: Schema.String, interval: Schema.Finite, running: Schema.Boolean }),
      output: Reading,
    },
  },
})
