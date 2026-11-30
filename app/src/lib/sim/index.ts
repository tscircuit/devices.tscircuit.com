/**
 * Simulated devices that speak the same serial protocols as the hardware. Use them to develop and
 * test an application without anything plugged in:
 *
 *   const manager = new DeviceManager({ backend: new SimBackend([new SimStepper()]) })
 */
import { Listeners } from "../transport.ts"
import type { PortInfo, SerialBackend, SerialLink } from "../transport.ts"

let counter = 0
const serial = () => "51a0000000" + (++counter).toString(16).padStart(6, "0")

export abstract class SimDevice {
  abstract readonly info: PortInfo
  private data = new Listeners<Uint8Array>()
  private closing = new Listeners<Error | undefined>()
  private timers: Array<ReturnType<typeof setInterval>> = []
  open = false

  /** A command line arrived from the host. */
  protected abstract receive(line: string): void
  /** The host opened the port. Start streaming here with `every`. */
  protected started(): void {}
  protected stopped(): void {}

  protected print(line: string | object): void {
    if (this.open) this.data.emit(new TextEncoder().encode((typeof line === "string" ? line : JSON.stringify(line)) + "\r\n"))
  }

  protected every(ms: number, work: () => void): void {
    const timer = setInterval(work, ms)
    timer.unref?.()
    this.timers.push(timer)
  }

  /** Used by the backend. `error` simulates the cable being pulled. */
  end(error?: Error): void {
    if (!this.open) return
    this.open = false
    for (const timer of this.timers.splice(0)) clearInterval(timer)
    this.stopped()
    this.closing.emit(error)
    this.data = new Listeners()
    this.closing = new Listeners()
  }

  connect(): SerialLink {
    if (this.open) throw Error(`${this.info.path} is in use by another program.`)
    this.open = true
    let tail = ""
    const decoder = new TextDecoder()
    this.started()
    return {
      path: this.info.path,
      write: async (bytes) => {
        if (!this.open) throw Error("Device disconnected.")
        tail += typeof bytes === "string" ? bytes : decoder.decode(bytes, { stream: true })
        const lines = tail.split("\n")
        tail = lines.pop() ?? ""
        for (const line of lines) if (line.trim()) this.receive(line.trim())
      },
      onData: (listener) => this.data.add(listener),
      onClose: (listener) => this.closing.add(listener),
      setSignals: async () => {},
      getSignals: async () => ({ clearToSend: false, dataSetReady: false, dataCarrierDetect: false }),
      close: async () => this.end(),
    }
  }
}

export class SimBackend implements SerialBackend {
  devices: SimDevice[]

  constructor(devices: SimDevice[] = []) {
    this.devices = devices
  }

  plug(device: SimDevice): void {
    this.devices.push(device)
  }

  unplug(device: SimDevice): void {
    this.devices = this.devices.filter((d) => d !== device)
    device.end(Error("Device disconnected."))
  }

  async list(): Promise<PortInfo[]> {
    return this.devices.map((d) => ({ ...d.info }))
  }

  async open(path: string): Promise<SerialLink> {
    const device = this.devices.find((d) => d.info.path === path)
    if (!device) throw Error("USB serial device is no longer available.")
    return device.connect()
  }
}

const resolutions: Record<string, number> = { full: 1, half: 2, quarter: 4, eighth: 8, sixteenth: 16 }

/** A stepper controller that reports protocol 3 telemetry and moves an imaginary motor. */
export class SimStepper extends SimDevice {
  readonly info: PortInfo
  name: string
  mode: "stopped" | "steps" | "continuous" | "braking" = "stopped"
  position = 0
  private direction = 1
  private speed = 40
  private resolution = "full"
  private total = 0
  private executed = 0
  private reason = "Boot: motor disabled"
  private heartbeat = 0
  private last = 0
  private boot = Date.now()

  constructor({ name = "Simulated NEMA17", path = "sim-stepper-" + (counter + 1), id = serial() } = {}) {
    super()
    this.name = name
    this.info = { path, vendorId: 0x2e8a, productId: 0x000a, serialNumber: id, product: name, manufacturer: "tscircuit" }
  }

  protected override started(): void {
    this.last = Date.now()
    let sent = 0
    this.every(25, () => {
      const now = Date.now()
      this.advance(now)
      if (now - sent >= (this.mode === "stopped" ? 250 : 100)) {
        sent = now
        this.print(this.telemetry())
      }
    })
  }

  protected override stopped(): void {
    this.halt("USB disconnected")
  }

  private halt(reason: string): void {
    if (this.mode !== "stopped") this.print({ ...this.telemetry(), motion_mode: "stopped", motor_enabled: false, stop_reason: reason })
    this.mode = "stopped"
    this.reason = reason
  }

  private advance(now: number): void {
    const dt = (now - this.last) / 1000
    this.last = now
    if (this.mode === "stopped") return
    if (now - this.heartbeat > 1500) return this.halt("Heartbeat lost")
    if (this.mode === "braking") return this.halt("Jog release complete")
    const factor = resolutions[this.resolution] ?? 1
    const steps = this.mode === "steps" ? Math.min(this.speed * dt, this.total - this.executed) : this.speed * dt
    this.executed += steps
    this.position += (this.direction * steps) / factor
    if (this.mode === "steps" && this.executed >= this.total) {
      this.position = Math.round(this.position * factor) / factor
      this.halt("Step move complete")
    }
  }

  private telemetry() {
    const moving = this.mode !== "stopped"
    const factor = resolutions[this.resolution] ?? 1
    return {
      type: "telemetry", protocol: 3, uptime_ms: Date.now() - this.boot, temperature_c: 27.5,
      device_name: this.name, usb_name: this.name, usb_name_supported: true, usb_name_error: null,
      device_id: this.info.serialNumber, restarting: false, led_on: moving, led_mode: moving ? "running" : "off",
      threshold_c: 65, alarm_active: false, buzzer_on: false, buzzer_frequency_hz: 0, song_playing: false, song_note: 0,
      sensor_error: null, thermal_alert: false, driver_fault_asserted: false, step_resolution: this.resolution,
      steps_per_revolution: 200 * factor, supported_resolutions: Object.keys(resolutions),
      motor_enabled: moving, motion_mode: this.mode, direction: this.direction, speed_sps: this.speed,
      acceleration_sps2: 100, profile_speed_sps: moving ? this.speed : 0, late_steps: 0, max_step_lateness_us: 0,
      steps_remaining: this.mode === "steps" ? Math.round(this.total - this.executed) : null,
      steps_executed: Math.round(this.executed), stop_reason: this.reason,
      position_full_steps: Math.round(this.position * 16) / 16, position_session: "sim-" + this.boot,
      current_a: moving ? 0.42 : 0.02, current_available: true, board: "Simulated NEMA17 controller",
      board_id: "simulator", mcu: "Simulator", driver: "Simulated STEP/DIR", firmware: "simulator", firmware_version: "0.0.0",
      capabilities: {
        led_colors: [], pd_voltages: [], song_supported: false, resolutions, full_steps_per_revolution: 200,
        min_speed_sps: 1, max_speed_sps: 4000, acceleration_supported: true, deceleration_supported: true,
        jog_update_supported: true, min_acceleration_sps2: 10, max_acceleration_sps2: 10000,
        default_acceleration_sps2: 100, max_steps: 100000, start_below_c: 60, shutdown_c: 75, threshold_min_c: 10,
        threshold_max_c: 74, buzzer_hz: 2731, heartbeat_timeout_ms: 1500,
        step_note: "Simulated motor. No hardware is attached.", current_note: "Simulated current.",
      },
      led_selection: "auto",
    }
  }

  protected receive(line: string): void {
    let msg: Record<string, any>
    try {
      msg = JSON.parse(line)
    } catch {
      return this.print({ type: "ack", id: null, ok: false, error: "Invalid JSON" })
    }
    const now = Date.now()
    if (msg.cmd === "heartbeat") {
      this.heartbeat = now
      return
    }
    const fail = (error: string) => this.print({ type: "ack", id: msg.id, ok: false, error })
    const motion = () => {
      if (now - this.heartbeat > 1000) return "Waiting for browser heartbeat"
      if (!(msg.resolution in resolutions)) return "Unsupported step resolution"
      if (!(msg.speed_sps > 0) || msg.speed_sps > 4000) return "Speed out of range"
      if (msg.direction !== 1 && msg.direction !== -1) return "Direction must be 1 or -1"
      return null
    }
    if (msg.cmd === "start" || msg.cmd === "jog") {
      const finite = msg.cmd === "start" && msg.mode === "steps"
      const error = motion() ?? (finite && !(Number.isInteger(msg.steps) && msg.steps > 0 && msg.steps <= 100000) ? "Steps out of range" : null)
      if (error) return fail(error)
      if (msg.cmd === "jog" && this.mode === "steps") return fail("Finite move in progress")
      this.advance(now)
      this.mode = finite ? "steps" : "continuous"
      this.direction = msg.direction
      this.speed = msg.speed_sps
      this.resolution = msg.resolution
      this.total = finite ? msg.steps : 0
      this.executed = 0
      this.reason = "Running"
    } else if (msg.cmd === "decelerate") {
      if (this.mode === "steps") return fail("Deceleration requires continuous motion")
      if (this.mode === "continuous") this.mode = "braking"
    } else if (msg.cmd === "stop") this.halt("Stopped by user")
    else if (msg.cmd === "status") this.print(this.telemetry())
    else if (msg.cmd === "set_device_name") {
      if (this.mode !== "stopped") return fail("Stop motor before renaming")
      this.name = String(msg.name).slice(0, 32)
    } else if (!["beep", "set_threshold", "stop_song"].includes(msg.cmd)) return fail("Unknown command")
    this.print({ type: "ack", id: msg.id, ok: true, threshold_c: 65, device_name: this.name, restarting: false })
  }
}

/** A BLDC controller that reports bldc-1 telemetry. Arming and runs follow the real session rules. */
export class SimBldc extends SimDevice {
  readonly info: PortInfo
  private armed = false
  private running = false
  private percent = 0
  private direction = 1
  private endsAt = 0
  private voltage = 9
  private heartbeat = 0
  private session = false
  private reason = "Ready"
  private lastStop = "None"
  private boot = Date.now()

  constructor({ path = "sim-bldc-" + (counter + 1), id = serial() } = {}) {
    super()
    this.info = { path, vendorId: 0x2e8a, productId: 0x000a, serialNumber: id, product: "Pico", manufacturer: "Raspberry Pi" }
  }

  protected override started(): void {
    this.every(250, () => {
      this.check()
      this.print(this.telemetry())
    })
    this.print(this.telemetry())
  }

  protected override stopped(): void {
    this.disarm("USB disconnected")
    this.session = false
  }

  private disarm(reason: string): void {
    if (this.running || this.armed) this.lastStop = reason
    this.running = this.armed = false
    this.percent = 0
    this.reason = reason
  }

  private check(): void {
    const now = Date.now()
    if ((this.running || this.armed) && now - this.heartbeat > 1000) this.disarm("Heartbeat or USB connection lost")
    if (this.running && this.endsAt && now >= this.endsAt) this.disarm("Timed run complete")
  }

  private telemetry() {
    const now = Date.now()
    const zero = { input_a: 0.9, input_enabled: true, align_a: 1, phase_a: 2, phase_enabled: true, lock_a: 2, lock_enabled: true, sense_ocp_enabled: true, vds_ocp_enabled: true, vds_v: 0.5 }
    return {
      type: "telemetry", protocol: "bldc-1", firmware: "native-bldc", firmware_version: "0.0.0", firmware_build: "simulator",
      device_id: this.info.serialNumber, board: "RP2040 / MCT8329A", motor: "Simulated",
      state: this.running ? "running" : this.armed ? "armed" : "idle", reason: this.reason, armed: this.armed,
      motor_enabled: this.running, power_ready: true, pd_voltage_requested: this.voltage, pd_voltages: [5, 9, 15, 20],
      pd_change_while_powered: true, vbus_v: this.voltage + 0.02, vmotor_v: this.voltage - 0.03,
      feed_current_a: this.running ? 0.05 + this.percent / 400 : 0.012, feed_delta_a: this.running ? this.percent / 400 : 0,
      electrical_hz: this.running ? this.percent * 2 : 0, fg_edges: this.running ? 12 : 0, command_percent: this.percent,
      direction: this.direction, direction_supported: true, remaining_ms: this.running && this.endsAt ? Math.max(0, this.endsAt - now) : 0,
      led: this.running ? "green" : this.armed ? "amber_flash" : "amber", gate_fault: 0, controller_fault: 0, max_percent: 100,
      max_run_ms: 60000, continuous_supported: true, phase_limit_a: 2, heartbeat_timeout_ms: 1000,
      decoded_command_percent: this.percent, applied_duty_percent: this.percent, set_duty_percent: this.percent, knob_raw: 0,
      watchdog_reset: false, peak_feed_delta_a: 0, min_run_voltage_v: this.voltage, last_stop_reason: this.lastStop,
      last_trip: "None", trip_voltage_v: 0, trip_feed_delta_a: 0, trip_fault_n: 0, trip_pd_n: 0, trip_knob_raw: 0,
      trip_gate_fault: 0, trip_controller_fault: 0, current_limits_supported: true, limits_verified: true,
      hardware_input_limit_a: 1.233, current_limits: zero, data_usb_present: true, data_vbus_present: true, dial_percent: 0,
      dial_arm_status: "", arm_button_down: false, uptime_ms: now - this.boot,
      fault_event: { id: 0, at_ms: 0, reason: "None", stopped: false, gate: 0, controller: 0, voltage_v: 0, current_a: 0, input_a: 0, align_a: 0, phase_a: 0, lock_a: 0, vds_v: 0 },
    }
  }

  protected receive(line: string): void {
    if (!line.startsWith("{")) {
      if (line === "status") this.print(this.telemetry())
      if (line === "stop") this.disarm("Serial stop")
      return
    }
    let msg: Record<string, any>
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    const now = Date.now()
    if (msg.cmd === "heartbeat") {
      if (this.session) this.heartbeat = now
      return
    }
    this.check()
    let error = ""
    const live = this.session && now - this.heartbeat <= 1000
    if (msg.cmd === "hello") {
      this.disarm("Browser connected: disarmed")
      this.session = true
      this.heartbeat = 0
    } else if (msg.cmd === "stop") this.disarm("Stopped")
    else if (msg.cmd === "arm") {
      if (!live) error = "Heartbeat required before arming"
      else {
        this.armed = true
        this.reason = "Armed"
      }
    } else if (msg.cmd === "start") {
      const ms = msg.duration_ms
      if (!this.armed) error = "Arm before starting"
      else if (!(msg.percent >= 0 && msg.percent <= 100)) error = "Percent must be 0-100"
      else if (!Number.isInteger(ms) || (ms !== 0 && (ms < 100 || ms > 60000))) error = "Duration must be 0 or 100-60000 ms"
      else {
        this.running = msg.percent > 0
        this.percent = msg.percent
        this.direction = msg.direction === -1 ? -1 : 1
        this.endsAt = ms ? now + ms : 0
        this.reason = "Running"
      }
    } else if (msg.cmd === "set_speed") {
      if (!this.running) error = "Not running"
      else this.percent = msg.percent
    } else if (msg.cmd === "set_pd_voltage") {
      if (![5, 9, 15, 20].includes(msg.voltage)) error = "Unsupported voltage"
      else {
        this.disarm("Voltage change")
        this.voltage = msg.voltage
      }
    } else if (!["status", "set_current_limits"].includes(msg.cmd)) error = "Unknown command"
    if (Number.isInteger(msg.id)) this.print({ type: "ack", protocol: "bldc-1", id: msg.id, ok: !error, error })
    this.print(this.telemetry())
  }
}

type ModuleKind = "buzzer" | "resetter" | "encoder" | "potentiometer"
const versions: Record<ModuleKind, string> = { buzzer: "2.0.0", resetter: "2.0.0", encoder: "1.0.0", potentiometer: "1.0.0" }

/** A console module: answers `id`, `help` and its own commands; knobs stream readings. */
export class SimModule extends SimDevice {
  readonly info: PortInfo
  readonly kind: ModuleKind
  /** Every command received, for assertions in tests. */
  received: string[] = []
  /** Encoder detents or potentiometer position (0 to 255). Change it to simulate a turn. */
  value = 0
  pressed = false
  private output = true
  private led = false
  private boot = Date.now()

  constructor(kind: ModuleKind, { path, id }: { path?: string; id?: string } = {}) {
    super()
    this.kind = kind
    // The resetter is a Pico with a unique serial number. The CH552 modules have none.
    const pico = kind === "resetter"
    const serialNumber = id ?? (pico ? serial() : undefined)
    this.info = {
      path: path ?? `sim-${kind}-${pico ? counter : ++counter}`, vendorId: pico ? 0x2e8a : 0x1209,
      productId: pico ? 0x000a : 0xc550, serialNumber, product: pico ? "Pico" : "CH55xduino",
    }
  }

  protected override started(): void {
    if (this.kind === "encoder") this.every(250, () => this.print({ module: "dial", count: this.value >>> 0, pressed: this.pressed ? 1 : 0, invalid: 0, uptime_ms: Date.now() - this.boot, led: this.led ? 1 : 0 }))
    if (this.kind === "potentiometer") this.every(250, () => this.print({ module: "position", raw: this.value & 255, max: 255, uptime_ms: Date.now() - this.boot, led: this.led ? 1 : 0 }))
  }

  protected receive(line: string): void {
    this.received.push(line)
    const [command, ...args] = line.split(" ")
    const number = (text: string | undefined, low: number, high: number) => {
      const n = Number(text)
      return text !== undefined && /^\d+(\.\d+)?$/.test(text) && n >= low && n <= high ? n : null
    }
    if (command === "id") return this.print(`DEVICE tscircuit ${this.kind} ${versions[this.kind]}`)
    if (command === "help" || command === "?") return this.print("id | help | status | led on | led off")
    if (command === "led" && ["on", "off"].includes(args[0] ?? "")) {
      this.led = args[0] === "on"
      return this.print(this.kind === "buzzer" ? "OK" : "OK led=" + args[0])
    }
    const power = () => this.print(`OK out=${this.output ? "on" : "off"} vin=5.012 vout=${this.output ? "5.004" : "0.000"}`)
    if (this.kind === "buzzer") {
      if (command === "status") return this.print("STATUS idle")
      if (command === "stop" || line === "beep") return this.print("OK")
      if (command === "beep") return this.print(number(args[0], 0, 10000) === null ? "ERR duration must be 0-10000 ms" : "OK")
      if (command === "tone")
        return this.print(number(args[0], 20, 4000) === null || number(args[1], 1, 10000) === null ? "ERR tone <20-4000 Hz> <1-10000 ms>" : "OK")
    } else if (this.kind === "resetter") {
      if (command === "status") return power()
      if (command === "on" || command === "off") {
        this.output = command === "on"
        return power()
      }
      if (command === "cycle" || command === "reset") {
        const seconds = args[0] === undefined ? 1 : number(args[0], 0.01, 60)
        if (seconds === null) return this.print("ERR cycle duration is 0.01-60 seconds")
        this.output = false
        const timer = setTimeout(() => (this.output = true), seconds * 1000)
        timer.unref?.()
        return this.print("OK cycling")
      }
    } else if (command === "status") return this.print("OK")
    this.print("ERR unknown command; try help")
  }
}

/** Builds simulated devices from names such as `stepper`, `bldc`, `buzzer`, `stepper:X axis`. */
export function simulatedDevices(names: string[]): SimDevice[] {
  return names.map((entry) => {
    const [kind, label] = entry.split(":")
    if (kind === "stepper") return new SimStepper(label ? { name: label } : {})
    if (kind === "bldc") return new SimBldc()
    if (kind && kind in versions) return new SimModule(kind as ModuleKind)
    throw Error(`Unknown simulated device "${entry}". Use stepper, bldc, ${Object.keys(versions).join(", ")}.`)
  })
}
