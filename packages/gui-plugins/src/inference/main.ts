import type { Plugin } from "@opencode/plugin/gui/main"
import { Inference } from "./contract"
import { createReader } from "./reader"

const setup: Plugin.MainSetup = (ctx) => {
  const reader = createReader()

  ctx.onCleanup(reader.dispose)
  ctx.provide(Inference, {
    sample: (input, caller) => reader.read(input, caller.signal),
  })
}

export default setup
