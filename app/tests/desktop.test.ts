import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { startDesktop } from "../src/desktop/server.ts"
import type { Desktop } from "../src/desktop/server.ts"
import { Settings } from "../src/desktop/settings.ts"
import { DeviceManager } from "../src/lib/index.ts"
import { SimBackend, SimModule, SimStepper } from "../src/lib/sim/index.ts"

const { plan } = createRequire(import.meta.url)("../ui/motorcontrol.js")
let desktop: Desktop | undefined
afterEach(async () => {
  await desktop?.close()
  desktop = undefined
})

async function launch(...devices: ConstructorParameters<typeof SimBackend>[0] & object) {
  const backend = new SimBackend(devices)
  const settingsFile = join(mkdtempSync(join(tmpdir(), "tscircuit-devices-")), "nested", "settings.json")
  desktop = await startDesktop({
    manager: new DeviceManager({ backend }), open: false, port: 0, settingsFile,
    devicesDir: resolve(import.meta.dir, "../../web"), motorcontrolDir: resolve(import.meta.dir, "fixtures/motorcontrol"),
  })
  const origin = desktop.sites.devices
  const call = async (op: string, data: object = {}, headers: Record<string, string> = {}, at = origin) => {
    const response = await fetch(`${at}/api/${op}`, {
      method: "POST", body: JSON.stringify(data),
      headers: { "Content-Type": "application/json", Origin: at, "X-Tscircuit-Devices": desktop!.token, ...headers },
    })
    const body = (await response.json()) as { result?: any; error?: string }
    if (!response.ok) throw Object.assign(Error(body.error), { status: response.status })
    return body.result
  }
  return { backend, settingsFile, origin, call }
}

test("serves both sites with the bridge added, each on its own origin", async () => {
  const { origin } = await launch()
  const home = await (await fetch(origin + "/")).text()
  expect(home).toContain('<script src="/_desktop/bridge.js" data-site="devices"></script><script src="/_desktop/devices.js"></script>')
  expect(home.indexOf("/_desktop/bridge.js")).toBeLessThan(home.indexOf("app.js"))
  const bench = await (await fetch(desktop!.sites.motorcontrol + "/motor-bench.html")).text()
  expect(bench).toContain('data-site="motorcontrol"></script><script src="/_desktop/motorcontrol.js">')
  expect(desktop!.sites.motorcontrol).not.toBe(origin)
  expect((await fetch(origin + "/_desktop/bridge.js")).headers.get("content-type")).toContain("javascript")
  expect((await fetch(origin + "/app.js")).status).toBe(200)
  expect((await fetch(origin + "/..%2f..%2fpackage.json")).status).toBe(404)
  expect((await fetch(origin + "/_desktop/..%2fpackage.json")).status).toBe(404)
  const docs = await fetch(origin + "/docs/buzzer/", { redirect: "manual" })
  expect([docs.status, docs.headers.get("location")]).toEqual([302, "https://devices.tscircuit.com/docs/buzzer/"])
})

test("USB is refused to other origins, other hosts and tabs without the secret", async () => {
  const { call, origin } = await launch(new SimStepper())
  const refused: Array<Record<string, string>> = [{ Origin: "https://example.com" }, { "X-Tscircuit-Devices": "wrong" }, { Origin: desktop!.sites.motorcontrol! }]
  for (const headers of refused)
    await expect(call("devices", {}, headers)).rejects.toMatchObject({ status: 403 })
  expect((await fetch(origin + "/", { headers: { Host: "evil.example" } })).status).toBe(403)
  expect((await fetch(origin + "/api/read?key=x")).status).toBe(403)
  // The motor site reaches the same devices through its own origin.
  expect((await call("devices", {}, {}, desktop!.sites.motorcontrol!)).devices).toHaveLength(1)
})

test("a page can open a device, stream from it, write to it and release it", async () => {
  const stepper = new SimStepper({ name: "X axis" })
  const { call, origin, backend } = await launch(stepper, new SimModule("buzzer"))
  const state = await call("devices")
  expect(state.devices.map((d: any) => [d.kind, d.family, d.label, d.busy])).toEqual([["stepper", "motor", "X axis", false], ["buzzer", "module", "Buzzer", false]])
  expect(state).toMatchObject({ auto: true, slots: {}, sites: { devices: origin, motorcontrol: desktop!.sites.motorcontrol } })
  await expect(call("open", { path: "/etc/passwd" })).rejects.toThrow("no longer available")

  const key = await call("open", { path: stepper.info.path, baudRate: 115200 })
  await expect(call("open", { path: stepper.info.path })).rejects.toThrow("in use in another")
  expect((await call("devices")).devices[0].busy).toBe(true)
  const headers = { "X-Tscircuit-Devices": desktop!.token }
  const stream = (await fetch(`${origin}/api/read?key=${key}`, { headers })).body!.getReader()
  const decoder = new TextDecoder()
  let text = ""
  const until = async (match: RegExp) => {
    while (!match.test(text)) {
      const { value, done } = await stream.read()
      if (done) throw Error("stream ended")
      text += decoder.decode(value)
    }
  }
  await until(/"type":"telemetry"/)
  const write = await fetch(`${origin}/api/write?key=${key}`, { method: "POST", headers: { ...headers, Origin: origin }, body: '{"cmd":"status","id":42}\n' })
  expect(write.status).toBe(200)
  await until(/"type":"ack","id":42,"ok":true/)

  // Pulling the cable ends the stream with an error, which the page reports as a disconnect.
  backend.unplug(stepper)
  await expect((async () => { for (;;) if ((await stream.read()).done) throw Error("ended cleanly") })()).rejects.not.toThrow("ended cleanly")
  expect((await call("devices")).devices).toHaveLength(1)
  expect(await call("close", { key })).toBe(true)
})

test("closing a motor session stops the motor and frees the port", async () => {
  const stepper = new SimStepper()
  const { call } = await launch(stepper)
  await call("devices")
  const key = await call("open", { path: stepper.info.path })
  const seen: string[] = []
  const receive = (stepper as any).receive.bind(stepper)
  ;(stepper as any).receive = (line: string) => (seen.push(line), receive(line))
  await call("close", { key })
  expect(seen).toEqual(['{"id":748,"cmd":"stop"}'])
  expect(stepper.open).toBe(false)
  expect((await call("devices")).devices[0].busy).toBe(false)
})

test("choices survive a restart; the secret stays the same so open tabs keep working", async () => {
  const { call, settingsFile } = await launch()
  await call("remember", { slot: "gantry:X", device: "one" })
  await call("remember", { slot: "gantry:Y", device: "two" })
  await call("remember", { slot: "bldc:", device: "one" })
  // Moving a controller to another axis frees the axis it had.
  expect(await call("remember", { slot: "gantry:Y", device: "one" })).toEqual({ "bldc:": "one", "gantry:Y": "one" })
  expect(await call("auto", { enabled: false })).toBe(false)
  for (const bad of [{ slot: "../x:X", device: "one" }, { slot: "gantry:X", device: "" }, { slot: "gantry:X", device: 7 }])
    await expect(call("remember", bad)).rejects.toThrow("Unknown dashboard connection.")
  const restarted = new Settings(settingsFile)
  expect([restarted.auto, restarted.slots, restarted.token]).toEqual([false, { "bldc:": "one", "gantry:Y": "one" }, desktop!.token])
  expect(JSON.parse(readFileSync(settingsFile, "utf8")).token).toBe(desktop!.token)
})

test("Quit from the page shuts the app down", async () => {
  const { call } = await launch()
  await call("quit")
  await desktop!.closed
})

const slot = (key: string, connected = false, hold: string[] = []) => ({ key, connected, hold: new Set(hold) })
const stepper = (key: string, busy = false) => ({ key, kind: "stepper", family: "motor", busy })
const bldc = (key: string) => ({ key, kind: "bldc", family: "motor", busy: false })
const picked = (result: any) => result.picks.map((p: any) => p.slot.key + "=" + p.device.key)

test("motor dashboards: one Connect button takes the only free controller of its kind", () => {
  const bench = [slot("motor-bench:")]
  expect(picked(plan(bench, [stepper("a")], {}, "stepper"))).toEqual(["motor-bench:=a"])
  expect(picked(plan(bench, [stepper("a"), bldc("m")], {}, "stepper"))).toEqual(["motor-bench:=a"])
  expect(picked(plan([slot("bldc:")], [stepper("a"), bldc("m")], {}, "bldc"))).toEqual(["bldc:=m"])
  expect(picked(plan(bench, [stepper("a", true), stepper("b")], {}, "stepper"))).toEqual(["motor-bench:=b"])
  // Two candidates: the last one used wins, otherwise the user picks.
  expect(picked(plan(bench, [stepper("a"), stepper("b")], { "motor-bench:": "b" }, "stepper"))).toEqual(["motor-bench:=b"])
  const unsure = plan(bench, [stepper("a"), stepper("b")], { "motor-bench:": "gone" }, "stepper")
  expect([unsure.picks, unsure.status]).toEqual([[], "2 controllers found. Choose Connect to pick one."])
  expect(plan(bench, [], {}, "stepper").status).toStartWith("Waiting for a controller")
  expect(plan(bench, [bldc("m")], {}, "stepper").status).toContain("Open Single BLDC")
  expect(plan(bench, [stepper("a", true)], {}, "stepper").status).toContain("in use in another")
  expect(plan([slot("motor-bench:", true)], [stepper("a", true)], {}, "stepper").status).toBe("")
})

test("motor dashboards: a manual disconnect holds, and a failed attempt waits its turn", () => {
  const held = plan([slot("motor-bench:", false, ["a"])], [stepper("a")], { "motor-bench:": "a" }, "stepper")
  expect([held.picks, held.status]).toEqual([[], "Disconnected. Choose Connect, or unplug and replug DATA, to reconnect."])
  const cooling = plan([slot("motor-bench:")], [stepper("a")], {}, "stepper", new Set(["a"]))
  expect([cooling.picks, cooling.status]).toEqual([[], "Connection failed. Trying again…"])
})

test("motor dashboards: a gantry never guesses an axis and reconnects every axis it was given", () => {
  const gantry = () => [slot("gantry:X"), slot("gantry:Y"), slot("gantry:Z")]
  const fresh = plan(gantry(), [stepper("a"), stepper("b")], {}, "stepper")
  expect(fresh.picks).toEqual([])
  expect(fresh.status).toContain("give it an axis")
  expect(picked(plan(gantry(), [stepper("a"), stepper("b"), stepper("c")], { "gantry:X": "b", "gantry:Z": "a" }, "stepper"))).toEqual(["gantry:X=b", "gantry:Z=a"])
  const partly = [slot("gantry:X", true), slot("gantry:Y")]
  expect(picked(plan(partly, [stepper("a", true), stepper("b")], { "gantry:X": "a", "gantry:Y": "b" }, "stepper"))).toEqual(["gantry:Y=b"])
  expect(plan(partly, [stepper("a", true)], { "gantry:X": "a", "gantry:Y": "b" }, "stepper").status).toStartWith("Waiting for another controller")
  // One controller saved to two axes still connects only once.
  expect(picked(plan(gantry(), [stepper("a")], { "gantry:X": "a", "gantry:Y": "a" }, "stepper"))).toEqual(["gantry:X=a"])
})
