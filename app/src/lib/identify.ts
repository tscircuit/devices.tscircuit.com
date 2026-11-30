import { onLines, raiseDtr } from "./transport.ts"
import type { PortInfo, SerialBackend } from "./transport.ts"

/** Motor controllers speak JSON telemetry; modules answer `id` with a DEVICE line. */
export type DeviceFamily = "motor" | "module"

export interface Identity {
  /** `stepper`, `bldc`, or a module kind such as `buzzer`, `resetter`, `encoder`, `potentiometer`. */
  kind: string
  family: DeviceFamily
  /** Hardware ID reported by the firmware. Unique per board when present. */
  id?: string
  version?: string
  name?: string
  board?: string
}

const PICO = 0x2e8a
/**
 * USB IDs that may be opened without the user selecting them: Pico CDC (motor controllers, USB
 * resetter) and the CH552 modules. CH340 bridges are left alone, because opening one resets many
 * unrelated development boards.
 */
const AUTO_IDS: Array<[number, number]> = [
  [PICO, 0x000a],
  [PICO, 0x0005],
  [0x1209, 0xc550],
]

export function autoIdentifiable(port: PortInfo): boolean {
  return AUTO_IDS.some(([vendor, product]) => port.vendorId === vendor && port.productId === product)
}

export function parseIdentity(line: string): Identity | null {
  const device = /^DEVICE tscircuit ([\w-]+) ([\w.-]+)$/.exec(line)
  if (device) return { kind: device[1]!, family: "module", version: device[2] }
  if (!line.startsWith("{")) return null
  let msg: Record<string, unknown>
  try {
    msg = JSON.parse(line)
  } catch {
    return null
  }
  if (msg?.type !== "telemetry" || !msg.device_id) return null
  const text = (...keys: string[]) => {
    const key = keys.find((k) => msg[k])
    return key ? String(msg[key]).slice(0, 64) : undefined
  }
  const bldc = msg.protocol === "bldc-1"
  return {
    kind: bldc ? "bldc" : "stepper",
    family: "motor",
    id: text("device_id"),
    version: text("firmware_version"),
    name: text("device_name"),
    board: bldc ? text("board") : text("board_id", "board", "driver"),
  }
}

/**
 * Opens a port briefly to learn what is on it. A motor controller is recognised from its own
 * telemetry, so nothing is written to it. A device that stays silent is asked `id` once.
 */
export async function identify(
  backend: SerialBackend,
  port: PortInfo,
  { listenMs = 700, replyMs = 1300 } = {},
): Promise<Identity | null> {
  const link = await backend.open(port.path, { baudRate: 115200 })
  let timers: Array<ReturnType<typeof setTimeout>> = []
  try {
    await raiseDtr(link)
    return await new Promise<Identity | null>((resolve) => {
      const ask = () => void link.write("id\n").catch(() => resolve(null))
      onLines(link, (line) => {
        const identity = parseIdentity(line)
        if (identity) resolve(identity)
      })
      link.onClose(() => resolve(null))
      // Only a Pico can be a motor controller, and those report within 250 ms.
      if (port.vendorId === PICO) timers.push(setTimeout(ask, listenMs))
      else ask()
      timers.push(setTimeout(() => resolve(null), listenMs + replyMs))
    })
  } finally {
    for (const timer of timers) clearTimeout(timer)
    timers = []
    await link.close()
  }
}
