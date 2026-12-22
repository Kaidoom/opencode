export * as Token from "./token.js"

const CHARS_PER_TOKEN = 4

export const estimate = (input: string) => {
  let tokens = input.length / CHARS_PER_TOKEN
  // Long base64 runs tokenize much more densely than prose, even after tool output is clipped.
  if (input.length >= 512) {
    for (const match of input.matchAll(/[A-Za-z0-9+/_-]{512,}/g)) {
      const run = match[0]
      if (!/[a-z]/.test(run) || !/[A-Z]/.test(run) || !/[0-9]/.test(run)) continue
      tokens += run.length * (0.8 - 1 / CHARS_PER_TOKEN)
    }
  }
  return Math.round(tokens)
}
