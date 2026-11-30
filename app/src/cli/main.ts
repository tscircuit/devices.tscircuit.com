#!/usr/bin/env node
import { run } from "./run.ts"

const abort = new AbortController()
process.once("SIGINT", () => abort.abort())
process.once("SIGTERM", () => abort.abort())

try {
  process.exitCode = await run(process.argv.slice(2), { out: (text) => console.log(text), signal: abort.signal })
} catch (error) {
  console.error((error as Error).message)
  process.exitCode = 1
}
// Serial handles and simulator timers must not keep a finished command alive.
process.exit()
