import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"

// This test enumerates devices and exercises an invalid endpoint only; it plays no audio.
const binary = process.argv[2]
assert.ok(binary)
const list = spawnSync(binary, ["--list"], { encoding: "utf8", timeout: 10_000, maxBuffer: 65_537 })
assert.equal(list.status, 0)
const catalog = JSON.parse(list.stdout)
assert.equal(catalog.version, 1)
assert.ok(Array.isArray(catalog.devices))
assert.ok(catalog.devices.length <= 64)
const input = `${JSON.stringify({ version: 1, sequence: 0, type: "open", id: "ai-pair-missing-device-test-00000000" })}\n`
const invalid = spawnSync(binary, ["--play"], { encoding: "utf8", input, timeout: 10_000, maxBuffer: 4096 })
assert.notEqual(invalid.status, 0)
const events = invalid.stdout
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line))
assert.deepEqual(events, [
  { version: 1, sequence: 0, type: "failed" },
  { version: 1, sequence: 1, type: "retired" },
])

const eof = spawnSync(binary, ["--play"], { encoding: "utf8", input: "", timeout: 10_000, maxBuffer: 4096 })
assert.equal(eof.status, 0)
assert.deepEqual(
  eof.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line)),
  [
    { version: 1, sequence: 0, type: "canceled" },
    { version: 1, sequence: 1, type: "retired" },
  ],
)

for (const badInput of ['{"version":true,"sequence":0,"type":"open","id":"x"}\n', '{"version":1', " ".repeat(2_600_001)]) {
  const bad = spawnSync(binary, ["--play"], { encoding: "utf8", input: badInput, timeout: 10_000, maxBuffer: 4096 })
  assert.notEqual(bad.status, 0)
  assert.deepEqual(
    bad.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
    [
      { version: 1, sequence: 0, type: "failed" },
      { version: 1, sequence: 1, type: "retired" },
    ],
  )
}

// A short command must be processed while the parent keeps the input pipe open.
const interactive = spawn(binary, ["--play"], { stdio: ["pipe", "pipe", "ignore"] })
let interactiveOutput = ""
interactive.stdout.setEncoding("utf8")
interactive.stdout.on("data", (chunk) => {
  interactiveOutput += chunk
})
const interactiveTimer = setTimeout(() => interactive.kill(), 5000)
const interactiveClosed = new Promise((resolve, reject) => {
  interactive.once("error", reject)
  interactive.once("close", resolve)
})
interactive.stdin.write(`${JSON.stringify({ version: 1, sequence: 0, type: "open", id: "ai-pair-missing-device-test-00000000" })}\n`)
assert.notEqual(await interactiveClosed, 0)
clearTimeout(interactiveTimer)
assert.deepEqual(
  interactiveOutput
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line)),
  [
    { version: 1, sequence: 0, type: "failed" },
    { version: 1, sequence: 1, type: "retired" },
  ],
)

// Monitoring a missing explicit output reports unknown without opening audio.
const monitorInput = `${JSON.stringify({ version: 1, sequence: 0, type: "monitor", id: "ai-pair-missing-device-test-00000000" })}\n`
const monitor = spawnSync(binary, ["--monitor"], { encoding: "utf8", input: monitorInput, timeout: 10_000, maxBuffer: 4096 })
assert.equal(monitor.status, 0)
assert.deepEqual(
  monitor.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line)),
  [
    { version: 1, sequence: 0, type: "state", muted: null },
    { version: 1, sequence: 1, type: "retired" },
  ],
)

const monitorStop = spawnSync(binary, ["--monitor"], {
  encoding: "utf8",
  input: `${monitorInput}${JSON.stringify({ version: 1, sequence: 1, type: "stop" })}\n`,
  timeout: 10_000,
  maxBuffer: 4096,
})
assert.equal(monitorStop.status, 0)
assert.deepEqual(
  monitorStop.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line)),
  [
    { version: 1, sequence: 0, type: "state", muted: null },
    { version: 1, sequence: 1, type: "retired" },
  ],
)

for (const badInput of ['{"version":true,"sequence":0,"type":"monitor","id":null}\n', '{"version":1', " ".repeat(2_600_001)]) {
  const bad = spawnSync(binary, ["--monitor"], { encoding: "utf8", input: badInput, timeout: 10_000, maxBuffer: 4096 })
  assert.notEqual(bad.status, 0)
  assert.deepEqual(
    bad.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
    [
      { version: 1, sequence: 0, type: "failed" },
      { version: 1, sequence: 1, type: "retired" },
    ],
  )
}

// The initial snapshot arrives while stdin remains open, without playing audio.
const liveMonitor = spawn(binary, ["--monitor"], { stdio: ["pipe", "pipe", "ignore"] })
let liveOutput = ""
let stopSent = false
liveMonitor.stdout.setEncoding("utf8")
liveMonitor.stdout.on("data", (chunk) => {
  liveOutput += chunk
  if (!stopSent && liveOutput.includes("\n")) {
    stopSent = true
    liveMonitor.stdin.end(`${JSON.stringify({ version: 1, sequence: 1, type: "stop" })}\n`)
  }
})
const liveTimer = setTimeout(() => liveMonitor.kill(), 5000)
const liveClosed = new Promise((resolve, reject) => {
  liveMonitor.once("error", reject)
  liveMonitor.once("close", resolve)
})
liveMonitor.stdin.write(`${JSON.stringify({ version: 1, sequence: 0, type: "monitor", id: null })}\n`)
assert.equal(await liveClosed, 0)
clearTimeout(liveTimer)
const liveEvents = liveOutput
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line))
assert.equal(liveEvents[0].version, 1)
assert.equal(liveEvents[0].sequence, 0)
assert.equal(liveEvents[0].type, "state")
assert.ok([true, false, null].includes(liveEvents[0].muted))
assert.deepEqual(liveEvents.at(-1), { version: 1, sequence: liveEvents.length - 1, type: "retired" })

// Build a test-only helper to exercise mute decisions without output hardware.
const { mkdtempSync, rmSync } = await import("node:fs")
const { tmpdir } = await import("node:os")
const { join, dirname } = await import("node:path")
const { fileURLToPath } = await import("node:url")
const testDirectory = mkdtempSync(join(tmpdir(), "ai-pair-mute-test-"))
try {
  const testBinary = join(testDirectory, "mute-decisions")
  const source = join(dirname(fileURLToPath(import.meta.url)), "main.swift")
  const compiled = spawnSync("xcrun", ["swiftc", "-D", "MUTE_TEST", source, "-o", testBinary], { encoding: "utf8", timeout: 120_000 })
  assert.equal(compiled.status, 0, compiled.stderr)
  const decisions = spawnSync(testBinary, ["--test-mute-decisions"], { encoding: "utf8", timeout: 10_000 })
  assert.equal(decisions.status, 0, decisions.stderr)
  assert.equal(decisions.stdout.trim(), "mute decisions passed")
} finally {
  rmSync(testDirectory, { recursive: true, force: true })
}
