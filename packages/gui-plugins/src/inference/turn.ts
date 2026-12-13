import type { SessionMessageInfo } from "@opencode/client/promise"
import type { Reading, Slot } from "./contract"

type Span = { start: number; end?: number }

// Parallel tool calls share wall time. Count their overlap once.
function duration(spans: Span[]) {
  let end = 0
  let total = 0

  for (const span of spans.sort((a, b) => a.start - b.start)) {
    if (span.end === undefined) {
      const start = Math.max(end, span.start)

      return (now: number) => total + Math.max(0, now - start)
    }

    const stop = span.end
    total += Math.max(0, stop - Math.max(end, span.start))
    end = Math.max(end, stop)
  }

  return () => total
}

export function turn(
  messages: readonly SessionMessageInfo[],
  time: { busy?: number; idle?: number } | undefined,
  running: boolean,
) {
  const last = messages.at(-1)
  const idle = last?.type === "idle" ? last.time.created : time?.idle
  const busy = time?.busy
  const start = busy !== undefined && (!running || !idle || busy >= idle) ? busy : undefined
  const generation: Span[] = []
  const tools: Span[] = []
  let first: number | undefined
  let sent: number | undefined
  let tokens = 0
  let timed = 0
  let measured = false
  let pending = false
  let reasoning = false

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]

    if (message.type === "idle") {
      if (i === messages.length - 1 && !running) continue
      break
    }

    if (start !== undefined && message.time.created < start && message.type !== "user") break

    if (message.type === "user") sent = message.time.created

    if (message.type !== "assistant") continue
    const step = message.time
    const firstTool = message.content.find((part) => part.type === "tool" && part.time.ran !== undefined)
    const stop = step.streamed ?? (firstTool?.type === "tool" ? firstTool.time.ran : undefined) ?? step.completed

    if (!stop && running) {
      pending = true
      reasoning = message.content.at(-1)?.type === "reasoning"
    }

    if (step.firstToken !== undefined) {
      first = (step.firstToken - step.created) / 1000
      generation.push({ start: step.firstToken, end: stop })
    }

    if (message.tokens) {
      const count = message.tokens.output + message.tokens.reasoning
      tokens += count
      measured = true

      if (step.firstToken !== undefined && stop && stop > step.firstToken) timed += Math.max(0, count - 1)
    }

    for (const part of message.content) {
      if (part.type !== "tool" || part.time.ran === undefined) continue
      tools.push({ start: part.time.ran, end: part.time.completed })
    }
  }

  const from = start ?? sent
  const until = running ? undefined : (idle ?? last?.time.created)
  const working = running && tools.some((tool) => tool.end === undefined)
  const generating = duration(generation)
  const executing = duration(tools)

  return {
    from,
    running,
    working,
    pending,
    reasoning,
    first,
    tokens: measured ? tokens : undefined,
    clock(now: number) {
      const end = until ?? now
      const seconds = generating(end) / 1000

      return {
        elapsed: from === undefined ? undefined : Math.max(0, (end - from) / 1000),
        generation: generation.length ? seconds : undefined,
        tools: executing(end) / 1000,
        average: !pending && seconds && timed ? timed / seconds : undefined,
      }
    },
  }
}

export function activeSlots(value?: Reading) {
  return value?.slots.filter((slot) => slot.phase !== "idle") ?? []
}

export function total(slots: readonly Slot[], key: "generated" | "rate") {
  if (!slots.length || slots.some((slot) => slot[key] === undefined && !(key === "rate" && slot.phase === "prefill")))
    return

  return slots.reduce((sum, slot) => sum + (slot[key] ?? 0), 0)
}

export type History = { start?: number; sample?: Reading; peak?: number }

// Slots carry no OpenCode session id. Never add their counters to the session's own token usage.
export function observe(previous: History, current: ReturnType<typeof turn>, reading: Reading): History {
  const slots = activeSlots(reading)
  const previousModel = activeSlots(previous.sample)[0]?.model

  const reset =
    previous.start !== current.from ||
    reading.status !== "online" ||
    previous.sample?.backend !== reading.backend ||
    (previousModel && slots[0]?.model && previousModel !== slots[0].model)

  const history = reset ? { start: current.from } : previous

  if (!current.running || current.working || !slots.length) return history

  if (slots.every((slot) => slot.phase !== "decoding")) return { ...history, sample: reading }
  const rate = total(slots, "rate")

  return { start: current.from, sample: reading, peak: rate == null ? history.peak : Math.max(history.peak ?? 0, rate) }
}
