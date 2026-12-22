import { expect, test } from "bun:test"
import { Token } from "@opencode/core/util/token"

test("dense base64 text is counted even when tool truncation split it", () => {
  const chunk = "iVBORw0KGgoAAAAN".repeat(1600)
  const bytes = JSON.stringify({ data: chunk + "\n[cut]\n" + chunk })
  expect(Token.estimate(bytes)).toBeGreaterThan(37_347)
})

test("ordinary text, short IDs and repetitive text keep the original estimate", () => {
  expect(Token.estimate("")).toBe(0)
  expect(Token.estimate("text".repeat(500))).toBe(500)
  expect(Token.estimate("An ID abcAB1234 ".repeat(100))).toBe(400)
})
