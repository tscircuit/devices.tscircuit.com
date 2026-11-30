import { BldcController } from "./devices/bldc.ts"
import { Buzzer, ModuleDevice, Potentiometer, RotaryEncoder, UsbResetter } from "./devices/module.ts"
import { StepperController } from "./devices/stepper.ts"
import { autoIdentifiable, identify } from "./identify.ts"
import type { Identity } from "./identify.ts"
import { NodeSerialBackend } from "./node-serial.ts"
import { delay } from "./transport.ts"
import type { PortInfo, SerialBackend, SerialLink } from "./transport.ts"

/** A USB serial port, with what was learned about the device on it. */
export interface Device extends PortInfo, Partial<Identity> {
  /**
   * Stable name for this physical device: the firmware's hardware ID, else a unique USB serial
   * number, else the USB port it is plugged into.
   */
  key: string
  label: string
  /** Open in this process, so it cannot be opened again. */
  busy: boolean
}

export type DeviceClient = StepperController | BldcController | ModuleDevice

export interface DeviceClients {
  stepper: StepperController
  bldc: BldcController
  buzzer: Buzzer
  resetter: UsbResetter
  encoder: RotaryEncoder
  potentiometer: Potentiometer
}

interface Known {
  mark: string
  identity: Identity | null
  tries: number
  retryAt: number
}

const kindNames: Record<string, string> = {
  stepper: "Stepper controller",
  bldc: "BLDC controller",
  buzzer: "Buzzer",
  resetter: "USB resetter",
  encoder: "Rotary encoder",
  potentiometer: "Potentiometer",
  display: "Flex display",
  motherboard: "RP2350 USB Motherboard",
  "esp32-motherboard": "ESP32-S3 Wi-Fi USB Motherboard",
}

/** Finds tscircuit devices, works out what each one is, and opens them as typed clients. */
export class DeviceManager {
  readonly backend: SerialBackend
  devices: Device[] = []
  private known = new Map<string, Known>()
  private held = new Set<string>()
  private scanning: Promise<Device[]> | null = null
  private paused = false

  constructor({ backend = new NodeSerialBackend() }: { backend?: SerialBackend } = {}) {
    this.backend = backend
  }

  /**
   * Lists serial devices. A newly attached device is opened once to identify it; the answer is
   * kept until it is unplugged. A device that does not answer is retried with a growing delay.
   */
  scan(): Promise<Device[]> {
    this.scanning ??= this.scanOnce().finally(() => {
      this.scanning = null
    })
    return this.scanning
  }

  private async scanOnce(): Promise<Device[]> {
    const ports = await this.backend.list()
    const present = new Set(ports.map((p) => p.path))
    for (const path of this.known.keys()) if (!present.has(path)) this.known.delete(path)
    await Promise.all(
      ports.map(async (port) => {
        const mark = [port.vendorId, port.productId, port.serialNumber, port.product].join("|")
        let seen = this.known.get(port.path)
        if (seen?.mark !== mark) this.known.set(port.path, (seen = { mark, identity: null, tries: 0, retryAt: 0 }))
        if (seen.identity || this.paused || this.held.has(port.path) || !autoIdentifiable(port) || Date.now() < seen.retryAt) return
        seen.identity = await identify(this.backend, port).catch(() => null)
        // Still starting, held by another program, or not one of ours.
        seen.tries++
        seen.retryAt = Date.now() + Math.min(30000, 1000 * 2 ** seen.tries)
      }),
    )
    const serials = ports.map((p) => p.serialNumber)
    this.devices = ports.map((port) => {
      const identity = this.known.get(port.path)?.identity ?? undefined
      const unique = port.serialNumber && serials.indexOf(port.serialNumber) === serials.lastIndexOf(port.serialNumber)
      return {
        ...port,
        ...identity,
        key: identity?.id ?? (unique ? port.serialNumber! : "port:" + port.path),
        label: identity?.name || (identity && kindNames[identity.kind]) || port.product || port.path,
        busy: this.held.has(port.path),
      }
    })
    return this.devices
  }

  /** Calls `listener` now and whenever a device is attached, removed, identified or opened. */
  watch(listener: (devices: Device[]) => void, intervalMs = 1000): () => void {
    let last = ""
    let stopped = false
    const tick = async () => {
      const devices = await this.scan().catch(() => this.devices)
      const state = JSON.stringify(devices)
      if (stopped || state === last) return
      last = state
      listener(devices)
    }
    void tick()
    const timer = setInterval(() => void tick(), intervalMs)
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }

  /** Opens a raw link and marks the port busy until it closes. */
  async openLink(path: string, options?: { baudRate?: number }): Promise<SerialLink> {
    await this.scanning?.catch(() => {})
    if (this.held.has(path)) throw Error("This device is already open.")
    this.held.add(path)
    try {
      const link = await this.backend.open(path, options)
      link.onClose(() => void this.held.delete(path))
      return link
    } catch (error) {
      this.held.delete(path)
      throw error
    }
  }

  /** Stops identifying devices while `work` runs, for example during a firmware update. */
  async exclusive<T>(work: () => Promise<T>): Promise<T> {
    await this.scanning?.catch(() => {})
    this.paused = true
    try {
      return await work()
    } finally {
      this.paused = false
      this.known.clear()
    }
  }

  /** Opens an identified device as its typed client. */
  async open(device: Device): Promise<DeviceClient> {
    if (!device.kind) throw Error(`${device.path} was not identified as a tscircuit device.`)
    const link = await this.openLink(device.path)
    if (device.kind === "stepper") return StepperController.attach(link)
    if (device.kind === "bldc") return BldcController.attach(link)
    return ModuleDevice.attach(link)
  }

  /**
   * Waits for a matching device to be plugged in, then opens it. `match` is a kind such as
   * `"stepper"`, a device key, or a predicate. With no argument, the first identified device.
   */
  async connect<K extends keyof DeviceClients>(match: K, options?: { timeoutMs?: number }): Promise<DeviceClients[K]>
  async connect(match?: string | ((device: Device) => boolean), options?: { timeoutMs?: number }): Promise<DeviceClient>
  async connect(match?: string | ((device: Device) => boolean), { timeoutMs = 30000 } = {}): Promise<DeviceClient> {
    const wanted =
      typeof match === "function"
        ? match
        : (d: Device) => !match || d.kind === match || d.key === match || d.path === match
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const device = (await this.scan()).find((d) => d.kind && !d.busy && wanted(d))
      if (device) return this.open(device)
      if (Date.now() > deadline)
        throw Error(typeof match === "string" ? `No ${kindNames[match] ?? match} found.` : "No matching device found.")
      await delay(500)
    }
  }
}

let shared: DeviceManager | undefined
const manager = () => (shared ??= new DeviceManager())

/** Lists attached devices using the computer's serial ports. */
export function listDevices(): Promise<Device[]> {
  return manager().scan()
}

/** Waits for a device of the given kind and opens it. See `DeviceManager.connect`. */
export function connect<K extends keyof DeviceClients>(match: K, options?: { timeoutMs?: number }): Promise<DeviceClients[K]>
export function connect(match?: string | ((device: Device) => boolean), options?: { timeoutMs?: number }): Promise<DeviceClient>
export function connect(match?: string | ((device: Device) => boolean), options?: { timeoutMs?: number }): Promise<DeviceClient> {
  return manager().connect(match, options)
}
