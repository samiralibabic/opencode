import { describe, expect } from "bun:test"
import path from "path"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Deferred, Effect, Fiber, Layer } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { LSP } from "@/lsp/lsp"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { TestInstance } from "../fixture/fixture"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(
    LayerNode.compile(LayerNode.group([LSP.node, Config.node, RuntimeFlags.node, EventV2Bridge.node]), [
      [RuntimeFlags.node, RuntimeFlags.layer()],
    ]),
    LayerNode.compile(CrossSpawnSpawner.node),
  ),
)

const fake = {
  config: {
    lsp: {
      fake: {
        command: [process.execPath, path.join(__dirname, "../fixture/lsp/fake-lsp-server.js")],
        extensions: [".repro"],
        // Makes the fake server hold hover responses until the next didChange.
        env: { FAKE_LSP_HOLD_HOVER: "1" },
      },
    },
  },
}

const sample = Effect.gen(function* () {
  const file = path.join((yield* TestInstance).directory, "sample.repro")
  yield* Effect.promise(() => Bun.write(file, "sample\n"))
  return file
})

// The idle sweep publishes lsp.updated after it has shut the servers down. The wait runs on the
// live clock so a sweep that never stops the server fails with a message instead of hanging.
const nextUpdate = Effect.gen(function* () {
  const events = yield* EventV2Bridge.Service
  const updated = yield* Deferred.make<void>()
  const unsubscribe = yield* events.listen((event) => {
    if (event.type === LSP.Event.Updated.type) Deferred.doneUnsafe(updated, Effect.void)
    return Effect.void
  })
  yield* Effect.addFinalizer(() => unsubscribe)
  return awaitWithTimeout(Deferred.await(updated), "idle server was not stopped", "5 seconds").pipe(TestClock.withLive)
})

describe("LSP idle shutdown", () => {
  it.instance(
    "stops a server idle for 10 minutes and spawns a new one on the next touch",
    () =>
      Effect.gen(function* () {
        const lsp = yield* LSP.Service
        const file = yield* sample
        yield* lsp.touchFile(file)
        expect(yield* lsp.status()).toHaveLength(1)

        yield* TestClock.adjust("9 minutes")
        expect(yield* lsp.status()).toHaveLength(1)

        const stopped = yield* nextUpdate
        yield* TestClock.adjust("1 minute")
        yield* stopped
        expect(yield* lsp.status()).toHaveLength(0)

        yield* lsp.touchFile(file)
        expect(yield* lsp.status()).toHaveLength(1)
      }).pipe(Effect.provide(TestClock.layer())),
    fake,
  )

  it.instance(
    "keeps a server used within the timeout",
    () =>
      Effect.gen(function* () {
        const lsp = yield* LSP.Service
        const file = yield* sample
        yield* lsp.touchFile(file)
        yield* TestClock.adjust("9 minutes")
        yield* lsp.touchFile(file)
        yield* TestClock.adjust("9 minutes")
        expect(yield* lsp.status()).toHaveLength(1)

        const stopped = yield* nextUpdate
        yield* TestClock.adjust("1 minute")
        yield* stopped
        expect(yield* lsp.status()).toHaveLength(0)
      }).pipe(Effect.provide(TestClock.layer())),
    fake,
  )

  it.instance(
    "keeps a server while a request is in flight",
    () =>
      Effect.gen(function* () {
        const lsp = yield* LSP.Service
        const file = yield* sample
        yield* lsp.touchFile(file)

        const hover = yield* lsp.hover({ file, line: 0, character: 0 }).pipe(Effect.forkChild)
        // Waits on real I/O from the server process, so this poll uses the live clock.
        yield* pollWithTimeout(
          lsp.diagnostics().pipe(Effect.map((all) => (Object.keys(all).length ? true : undefined))),
          "fake server did not receive the hover request",
        ).pipe(TestClock.withLive)

        yield* TestClock.adjust("15 minutes")
        expect(yield* lsp.status()).toHaveLength(1)

        yield* lsp.touchFile(file)
        yield* Fiber.join(hover)
        const stopped = yield* nextUpdate
        yield* TestClock.adjust("10 minutes")
        yield* stopped
        expect(yield* lsp.status()).toHaveLength(0)
      }).pipe(Effect.provide(TestClock.layer())),
    fake,
  )
})
