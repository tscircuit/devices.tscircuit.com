import { expect, test } from "bun:test"
import { Buzzer, DeviceManager, Potentiometer, RotaryEncoder, StepperController, UsbResetter, identify } from "../src/lib/index.ts"
import { SimBackend, SimBldc, SimModule, SimStepper } from "../src/lib/sim/index.ts"

function setup(...devices: ConstructorParameters<typeof SimBackend>[0] & object) {
  const backend = new SimBackend(devices)
  return { backend, manager: new DeviceManager({ backend }) }
}

test("identifies every kind of device and keeps the answer until it is unplugged", async () => {
  const stepper = new SimStepper({ name: "X axis" })
  const buzzer = new SimModule("buzzer")
  const { backend, manager } = setup(stepper, new SimBldc(), buzzer, new SimModule("resetter"), new SimModule("encoder"))
  backend.plug({ info: { path: "arduino", vendorId: 0x1a86, productId: 0x7523 }, connect: () => { throw Error("must not be opened") } } as never)
  const found = await manager.scan()
  expect(found.map((d) => d.kind)).toEqual(["stepper", "bldc", "buzzer", "resetter", "encoder", undefined])
  expect(found[0]).toMatchObject({ family: "motor", name: "X axis", label: "X axis", key: stepper.info.serialNumber!, busy: false })
  expect(found[2]).toMatchObject({ family: "module", version: "2.0.0", key: "port:" + buzzer.info.path })
  // A motor controller is recognised from its telemetry alone.
  const lines: string[] = []
  const receive = (stepper as any).receive.bind(stepper)
  ;(stepper as any).receive = (line: string) => (lines.push(line), receive(line))
  backend.unplug(stepper)
  expect((await manager.scan()).length).toBe(5)
  backend.plug(stepper)
  expect((await manager.scan()).at(-1)!.kind).toBe("stepper")
  expect(lines).toEqual([])
  expect(buzzer.received).toEqual(["id"])
})

test("a silent device is retried later instead of on every scan", async () => {
  let opens = 0
  const silent = { info: { path: "pico", vendorId: 0x2e8a, productId: 0x000a }, connect: () => { opens++; throw Error("busy") } }
  const { manager } = setup(silent as never)
  await manager.scan()
  await manager.scan()
  expect(opens).toBe(1)
  expect(manager.devices[0]!.kind).toBeUndefined()
})

test("stepper: a finite move needs no manual heartbeat and reports where it ended", async () => {
  const { manager } = setup(new SimStepper())
  const motor = await manager.connect("stepper")
  expect(motor.telemetry!.motion_mode).toBe("stopped")
  expect((await manager.scan())[0]!.busy).toBe(true)
  const result = await motor.move({ steps: -30, speed: 400, resolution: "half" })
  expect(result).toMatchObject({ completed: true, reason: "Step move complete", position: -15 })
  await expect(motor.move({ steps: 10, speed: 99999 })).rejects.toThrow("Speed out of range")
  await motor.jog({ direction: 1, speed: 200 })
  await motor.nextTelemetry((t) => t.motion_mode === "continuous")
  expect((await motor.release()).reason).toBe("Jog release complete")
  await motor.close()
  expect((await manager.scan())[0]!.busy).toBe(false)
})

test("stepper: motion stops when the program stops sending heartbeats", async () => {
  const { manager } = setup(new SimStepper())
  const motor = await manager.connect("stepper")
  await motor.jog({ direction: 1, speed: 100 })
  motor.stopHeartbeat()
  const stopped = await motor.nextTelemetry((t) => t.motion_mode === "stopped", 4000)
  expect(stopped.stop_reason).toBe("Heartbeat lost")
  await motor.close()
})

test("bldc: arming needs a live session, and a timed run ends by itself", async () => {
  const { manager } = setup(new SimBldc())
  const motor = await manager.connect("bldc")
  await expect(motor.start({ percent: 10, durationMs: 200 })).rejects.toThrow("Arm before starting")
  const done = await motor.run({ percent: 20, durationMs: 300 })
  expect(done).toMatchObject({ motor_enabled: false, armed: false, last_stop_reason: "Timed run complete" })
  await motor.close()
})

test("modules: typed commands, error replies and streamed readings", async () => {
  const encoder = new SimModule("encoder")
  const pot = new SimModule("potentiometer")
  const buzzerSim = new SimModule("buzzer")
  const { manager } = setup(buzzerSim, new SimModule("resetter"), encoder, pot)
  const buzzer = await manager.connect("buzzer")
  expect(buzzer).toBeInstanceOf(Buzzer)
  expect(buzzer.version).toBe("2.0.0")
  await buzzer.beep(100)
  await buzzer.tone(440, 200)
  await expect(buzzer.tone(5, 200)).rejects.toThrow("tone <20-4000 Hz>")
  expect(buzzerSim.received.slice(-3)).toEqual(["beep 100", "tone 440 200", "tone 5 200"])

  const resetter = await manager.connect("resetter")
  expect(resetter).toBeInstanceOf(UsbResetter)
  expect(await resetter.power()).toEqual({ output: true, inputVolts: 5.012, outputVolts: 5.004 })
  await resetter.cycle(0.05)
  expect((await resetter.power()).output).toBe(false)

  const dial = (await manager.connect("encoder")) as RotaryEncoder
  encoder.value = -3
  encoder.pressed = true
  expect(await new Promise((resolve) => dial.onChange(resolve))).toEqual({ detents: -3, pressed: true })
  const knob = (await manager.connect("potentiometer")) as Potentiometer
  pot.value = 128
  expect(await new Promise((resolve) => knob.onChange(resolve))).toEqual({ raw: 128, percent: 50 })
  for (const device of [buzzer, resetter, dial, knob]) await device.close()
})

test("unplugging an open device rejects pending work and reports the loss", async () => {
  const sim = new SimStepper()
  const { backend, manager } = setup(sim)
  const motor = (await manager.connect()) as StepperController
  const closed = new Promise<Error | undefined>((resolve) => motor.onClose(resolve))
  const pending = motor.nextTelemetry(() => false)
  backend.unplug(sim)
  await expect(pending).rejects.toThrow("Device disconnected.")
  expect((await closed)?.message).toBe("Device disconnected.")
  await expect(motor.status()).rejects.toThrow("Device disconnected.")
  expect(await manager.scan()).toEqual([])
  await expect(manager.connect("stepper", { timeoutMs: 100 })).rejects.toThrow("No Stepper controller found.")
})

test("identify gives up on a device that says nothing useful", async () => {
  const backend = new SimBackend([new SimModule("buzzer")])
  ;(backend.devices[0] as any).receive = () => {}
  expect(await identify(backend, backend.devices[0]!.info, { listenMs: 20, replyMs: 60 })).toBeNull()
})
