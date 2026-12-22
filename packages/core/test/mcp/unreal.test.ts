import { expect, test } from "bun:test"
import { unrealCapture } from "@opencode/core/mcp/unreal"

const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
const image = { mimeType: "image/png", data }
const args = { toolset_name: "EditorToolset.EditorAppToolset", tool_name: "CaptureEditorImage" }
const reply = (returnValue: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify({ returnValue }) }],
})

test("UE editor and asset screenshots become native images", () => {
  for (const tool_name of ["CaptureEditorImage", "CaptureAssetImage"]) {
    const result = unrealCapture("call_tool", { ...args, tool_name }, reply(image))
    expect(result.content).toEqual([{ type: "image", ...image }])
  }
})

test("UE viewport metadata stays available without the encoded image text", () => {
  const result = unrealCapture("call_tool", { ...args, tool_name: "CaptureViewport" }, reply({ image, cameraFOV: 90 }))
  expect(result.content).toEqual([{ type: "image", ...image }, ...reply({ cameraFOV: 90 }).content])
})

test("unrelated MCP calls, errors and malformed images pass through untouched", () => {
  const original = reply(image)
  expect(unrealCapture("other", args, original)).toBe(original)
  expect(unrealCapture("call_tool", { ...args, toolset_name: "other" }, original)).toBe(original)
  for (const r of [{ ...original, isError: true }, reply({ ...image, data: "broken" }), reply(null)]) {
    expect(unrealCapture("call_tool", args, r)).toBe(r)
  }
})
