import { expect, test } from "bun:test"
import type { SessionMessageAssistant, SessionMessageAssistantTool, SessionMessageInfo } from "@opencode/client/promise"
import { turn, observe } from "./turn"
import type { Reading } from "./contract"

const step: SessionMessageAssistant = {
  id: "one",
  type: "assistant",
  agent: "build",
  model: { id: "test", providerID: "local" },
  time: { created: 1000, firstToken: 1500, streamed: 2500, completed: 6500 },
  content: [],
  tokens: { input: 235, output: 6, reasoning: 5, cache: { read: 0, write: 0 } },
}

function tool(id: string, ran: number, completed: number): SessionMessageAssistantTool {
  return {
    id,
    name: "test",
    type: "tool",
    time: { created: ran, ran, completed },
    state: { status: "completed", input: {}, content: [{ type: "text", text: "ok" }] },
  }
}

test("one turn spans several responses and tools, while decode throughput excludes tool time and first-token waits", () => {
  const messages: SessionMessageInfo[] = [
    { type: "idle", id: "previous", outcome: "succeeded", time: { created: 500 } },
    { type: "user", id: "start", text: "", time: { created: 1000 } },
    { ...step, content: [tool("a", 2500, 5500), tool("b", 4500, 6500)] },
    { ...step, id: "two", time: { created: 6500, firstToken: 7000, streamed: 8000, completed: 8100 } },
    { type: "idle", id: "end", time: { created: 8200 }, outcome: "succeeded" },
  ]

  const result = turn(messages, { busy: 1000, idle: 8200 }, false)

  expect(result.tokens).toBe(22)
  expect(result.first).toBe(0.5)
  expect(result.clock(15500)).toEqual({ elapsed: 7.2, generation: 2, tools: 4, average: 10 })
  expect(turn(messages, { busy: 9100, idle: 8200 }, true).clock(9500).elapsed).toBe(0.4)
})

test("silent reasoning ticks without text and server counters never become session totals", () => {
  const current = turn(
    [
      {
        ...step,
        content: [{ type: "reasoning", text: "" }],
        tokens: undefined,
        time: { created: 1000, firstToken: 1100 },
      },
    ],
    { busy: 1000 },
    true,
  )

  const reading: Reading = {
    backend: "Basalt",
    status: "online",
    delay: 500,
    slots: [{ id: 0, phase: "decoding", rate: 120, generated: 567 }],
  }

  const history = observe({}, current, reading)

  expect(current.reasoning).toBe(true)
  expect(current.clock(2100).generation).toBe(1)
  expect(current.clock(3400).elapsed).toBe(2.4)
  expect(current.tokens).toBeUndefined()
  expect(history.peak).toBe(120)
  expect(observe(history, current, { ...reading, slots: [] })).toBe(history)
  expect(observe(history, turn([], { busy: 5100 }, true), { ...reading, slots: [] }).peak).toBeUndefined()
})
