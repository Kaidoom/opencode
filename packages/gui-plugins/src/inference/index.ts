import { Schema } from "effect"
import { Plugin, Store } from "@opencode/plugin/gui"
import { Backend } from "./contract"
import en from "./i18n/en"

export const metrics = [
  "state",
  "rate",
  "tokens",
  "elapsed",
  "model",
  "ttft",
  "prompt",
  "context",
  "drafts",
  "average",
  "peak",
  "generation",
  "tools",
] as const

export default Plugin.define({
  stores: {
    preferences: Store.global(
      Schema.Struct({
        enabled: Schema.Boolean,
        backend: Backend,
        interval: Schema.Number,
        endpoint: Schema.String,
        hidden: Schema.Array(Schema.Literals(metrics)),
      }),
      { enabled: true, backend: "auto", interval: 500, endpoint: "", hidden: [] },
    ),
  },
  i18n: { en },
})
