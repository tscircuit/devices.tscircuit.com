import { parseArgs } from "node:util"
import { DeviceManager } from "../lib/manager.ts"
import type { Device, DeviceClient } from "../lib/manager.ts"
import { BldcController } from "../lib/devices/bldc.ts"
import { Buzzer, ModuleDevice, Potentiometer, RotaryEncoder, UsbResetter } from "../lib/devices/module.ts"
import { StepperController } from "../lib/devices/stepper.ts"
import { SimBackend, simulatedDevices } from "../lib/sim/index.ts"
import { delay } from "../lib/transport.ts"
import type { SerialBackend } from "../lib/transport.ts"

const usage = `tscircuit-devices: control tscircuit USB devices and motor controllers

  tscircuit-devices app                      Open the tscircuit Devices desktop app
  tscircuit-devices list                     Show attached devices
  tscircuit-devices watch                    Print devices as they are plugged in and removed

  tscircuit-devices motor status
  tscircuit-devices motor move <steps>       Negative steps turn the other way
        [--speed 40] [--resolution full] [--acceleration N] [--hold]
  tscircuit-devices motor stop | beep | name <new name>

  tscircuit-devices bldc status | stop
  tscircuit-devices bldc run <percent> <ms> [--reverse]
  tscircuit-devices bldc voltage <5|9|15|20>

  tscircuit-devices buzzer beep [ms] | tone <hz> <ms> | stop
  tscircuit-devices resetter status | on | off | cycle [seconds]
  tscircuit-devices encoder | potentiometer  Print readings until Ctrl+C
  tscircuit-devices send <kind> <command>    Send a console command to a module

Options
  --device <id>      Choose between several devices of one kind (ID, port or name from "list")
  --json             Machine-readable output
  --timeout <s>      How long to wait for the device to be plugged in (default 5)
  --simulate <list>  Use simulated devices, e.g. --simulate stepper,bldc,buzzer
`

export interface CliIo {
  out: (text: string) => void
  /** Injected by tests. Defaults to the computer's serial ports, or the simulator with --simulate. */
  backend?: SerialBackend
  /** Aborts streaming commands (watch, encoder, potentiometer). Ctrl+C when run from a shell. */
  signal?: AbortSignal
}

export async function run(argv: string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    allowNegative: true,
    options: {
      device: { type: "string" },
      json: { type: "boolean", default: false },
      timeout: { type: "string", default: "5" },
      simulate: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
      speed: { type: "string", default: "40" },
      resolution: { type: "string", default: "full" },
      acceleration: { type: "string" },
      hold: { type: "boolean", default: false },
      reverse: { type: "boolean", default: false },
      open: { type: "boolean", default: true },
      port: { type: "string" },
      motorcontrol: { type: "string" },
    },
  })
  const [command, ...rest] = positionals
  if (!command || values.help) {
    io.out(usage)
    return command || values.help ? 0 : 1
  }
  const backend = io.backend ?? (values.simulate ? new SimBackend(simulatedDevices(values.simulate.split(","))) : undefined)
  const manager = new DeviceManager(backend ? { backend } : {})
  const timeoutMs = Number(values.timeout) * 1000
  const print = (value: unknown, text: string) => io.out(values.json ? JSON.stringify(value) : text)
  const number = (text: string | undefined, name: string) => {
    const n = Number(text)
    if (text === undefined || !Number.isFinite(n)) throw Error(`${name} must be a number.`)
    return n
  }
  const aborted = () => new Promise<void>((resolve) => io.signal?.addEventListener("abort", () => resolve(), { once: true }))

  /** Finds the one device this command is for, waiting briefly for it to be plugged in. */
  async function open<T extends DeviceClient>(kind: string, type: abstract new (...args: never[]) => T): Promise<T> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const matches = (await manager.scan()).filter(
        (d) => d.kind === kind && (!values.device || [d.key, d.path, d.label].includes(values.device)),
      )
      if (matches.length > 1)
        throw Error(`Several ${kind} devices are attached. Add --device with one of: ${matches.map((d) => d.key).join(", ")}`)
      if (matches[0]) {
        const client = await manager.open(matches[0])
        if (!(client instanceof type)) throw Error(`${matches[0].label} is not a ${kind}.`)
        return client
      }
      if (Date.now() > deadline) throw Error(`No ${kind} found${values.device ? ` matching "${values.device}"` : ""}. Check the USB data cable.`)
      await delay(300)
    }
  }

  if (command === "app") {
    const { startDesktop } = await import("../desktop/server.ts")
    const desktop = await startDesktop({
      manager,
      open: values.open,
      port: values.port ? number(values.port, "--port") : undefined,
      motorcontrolDir: values.motorcontrol,
      log: io.out,
    })
    await Promise.race([desktop.closed, aborted()])
    await desktop.close()
    return 0
  }

  if (command === "list") {
    const devices = await manager.scan()
    print(devices, devices.length ? table(devices) : "No USB serial devices found.")
    return 0
  }

  if (command === "watch") {
    const stop = manager.watch((devices) => print(devices, devices.length ? table(devices) + "\n" : "No USB serial devices found.\n"))
    await aborted()
    stop()
    return 0
  }

  const [action, ...args] = rest
  if (command === "motor") {
    const motor = await open("stepper", StepperController)
    try {
      if (action === "status") {
        const t = await motor.status()
        print(t, `${t.device_name ?? "Stepper"} · ${t.device_id}\n${t.motor_enabled ? "Moving" : "Stopped"} · position ${t.position_full_steps} full steps · ${t.temperature_c ?? "—"} °C\n${t.stop_reason}`)
      } else if (action === "move") {
        const result = await motor.move({
          steps: number(args[0], "steps"),
          speed: number(values.speed, "--speed"),
          resolution: values.resolution,
          acceleration: values.acceleration === undefined ? undefined : number(values.acceleration, "--acceleration"),
          hold: values.hold,
        })
        print({ completed: result.completed, reason: result.reason, position: result.position }, `${result.reason} · position ${result.position} full steps`)
        if (!result.completed) return 1
      } else if (action === "stop") {
        await motor.stop()
        print({ ok: true }, "Stopped.")
      } else if (action === "beep") {
        await motor.beep()
        print({ ok: true }, "Beep requested.")
      } else if (action === "name") {
        if (!args.length) throw Error("Give the new name.")
        await motor.setName(args.join(" "))
        print({ ok: true }, "Saved. The controller is restarting under its new name.")
      } else throw Error("Use: motor status | move <steps> | stop | beep | name <new name>")
    } finally {
      await motor.close().catch(() => {})
    }
    return 0
  }

  if (command === "bldc") {
    const motor = await open("bldc", BldcController)
    try {
      if (action === "status") {
        const t = await motor.status()
        print(t, `BLDC · ${t.device_id}\n${t.state} · ${t.vmotor_v.toFixed(2)} V · ${t.feed_current_a.toFixed(3)} A · ${t.electrical_hz.toFixed(1)} Hz\n${t.reason}`)
      } else if (action === "run") {
        const t = await motor.run({ percent: number(args[0], "percent"), durationMs: number(args[1], "ms"), direction: values.reverse ? -1 : 1 })
        print(t, `Stopped · ${t.last_stop_reason}`)
      } else if (action === "stop") {
        await motor.stop()
        print({ ok: true }, "Stopped and disarmed.")
      } else if (action === "voltage") {
        await motor.setMotorVoltage(number(args[0], "voltage") as 5)
        print({ ok: true }, `Requested ${args[0]} V.`)
      } else throw Error("Use: bldc status | run <percent> <ms> | stop | voltage <5|9|15|20>")
    } finally {
      await motor.close().catch(() => {})
    }
    return 0
  }

  if (command === "buzzer") {
    const buzzer = await open("buzzer", Buzzer)
    try {
      if (action === "beep") await buzzer.beep(args[0] === undefined ? 250 : number(args[0], "ms"))
      else if (action === "tone") await buzzer.tone(number(args[0], "hz"), number(args[1], "ms"))
      else if (action === "stop") await buzzer.stop()
      else throw Error("Use: buzzer beep [ms] | tone <hz> <ms> | stop")
      print({ ok: true }, "OK")
    } finally {
      await buzzer.close()
    }
    return 0
  }

  if (command === "resetter") {
    const resetter = await open("resetter", UsbResetter)
    try {
      if (action === "on") await resetter.on()
      else if (action === "off") await resetter.off()
      else if (action === "cycle") await resetter.cycle(args[0] === undefined ? 1 : number(args[0], "seconds"))
      else if (action !== "status") throw Error("Use: resetter status | on | off | cycle [seconds]")
      const power = await resetter.power()
      print(power, `Output ${power.output ? "on" : "off"} · in ${power.inputVolts} V · out ${power.outputVolts} V`)
    } finally {
      await resetter.close()
    }
    return 0
  }

  if (command === "encoder" || command === "potentiometer") {
    const knob = command === "encoder" ? await open("encoder", RotaryEncoder) : await open("potentiometer", Potentiometer)
    const lost = new Promise<void>((resolve) => knob.onClose(() => resolve()))
    if (knob instanceof RotaryEncoder) knob.onChange((r) => print(r, `${r.detents} detents${r.pressed ? " · pressed" : ""}`))
    else knob.onChange((r) => print(r, `${r.percent}% · raw ${r.raw}`))
    await Promise.race([aborted(), lost])
    await knob.close()
    return 0
  }

  if (command === "send") {
    if (!action || !args.length) throw Error("Use: send <kind> <command>, for example: send buzzer status")
    const device = await open(action, ModuleDevice)
    try {
      io.out(await device.send(args.join(" ")))
    } finally {
      await device.close()
    }
    return 0
  }

  throw Error(`Unknown command "${command}". Run tscircuit-devices --help.`)
}

function table(devices: Device[]): string {
  const rows = [
    ["KIND", "NAME", "ID", "VERSION", "PORT"],
    ...devices.map((d) => [d.kind ?? "unknown", d.label, d.key, d.version ?? "", d.path + (d.busy ? " (open)" : "")]),
  ]
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)))
  return rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column]!)).join("  ").trimEnd()).join("\n")
}
