import { GlobalRegistrator } from "@happy-dom/global-registrator"
import { afterAll, beforeAll, expect, test } from "bun:test"
import { createReader } from "./reader"

beforeAll(() => GlobalRegistrator.unregister())

afterAll(() => GlobalRegistrator.register())

test("two callers share a request; cancelling one does not interrupt the other or leave stale counters", async () => {
  const started = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<Response>()
  const paths: string[] = []

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      paths.push(new URL(request.url).pathname)
      started.resolve()

      return answer.promise
    },
  })

  const reader = createReader()
  const input = { endpoint: new URL("/slots", server.url).href, interval: 500, running: true }
  const first = new AbortController()
  const second = new AbortController()

  try {
    const cancelled = reader.read(input, first.signal).catch((error: Error) => error.name)
    await started.promise
    const waiting = reader.read(input, second.signal)
    first.abort()
    answer.resolve(
      Response.json([
        {
          id: 0,
          state: "decoding",
          model: "test",
          is_processing: true,
          generated: 12,
          tok_s: 13.5,
          prompt: "private-input",
        },
      ]),
    )
    const value = await waiting

    expect(await cancelled).toBe("AbortError")
    expect(value.slots[0].rate).toBe(13.5)
    expect(JSON.stringify(value)).not.toContain("private-input")
    expect((await reader.read(input, second.signal)).slots).toEqual(value.slots)
    expect(paths).toEqual(["/slots"])
  } finally {
    reader.dispose()
    await server.stop(true)
  }
})

test("idle polling slows down, failures back off and redirects never reach another path", async () => {
  const requests: string[] = []

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname
      requests.push(path)

      if (path === "/idle/slots")
        return Response.json([{ id: 0, is_processing: false, n_ctx: 1024, speculative: false }])

      if (path === "/idle/v1/models") return Response.json({ data: [{ id: "advertised" }] })

      if (path === "/empty/slots") return Response.json([])

      return new Response(null, { status: 302, headers: { location: "/other" } })
    },
  })

  const reader = createReader()

  const read = (path: string) =>
    reader.read(
      { endpoint: new URL(path, server.url).href, interval: 500, running: false },
      new AbortController().signal,
    )

  try {
    const idle = await read("/idle/slots")
    expect(idle.delay).toBeGreaterThan(500)
    expect(idle.slots[0].model).toBe("advertised")
    expect((await read("/empty/slots")).status).toBe("unloaded")
    const failure = await read("/redirect/slots")
    expect(failure.status).toBe("unavailable")
    expect(failure.delay).toBeGreaterThan(500)
    expect(requests).toEqual(["/idle/slots", "/idle/v1/models", "/empty/slots", "/redirect/slots"])
    await server.stop(true)
    expect((await read("/gone/slots")).status).toBe("unavailable")
  } finally {
    reader.dispose()
    await server.stop(true)
  }
})
