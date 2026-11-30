import { Listeners, onLines } from "../transport.ts"
import type { SerialLink } from "../transport.ts"

export interface Ack {
  type: "ack"
  id: number
  ok: boolean
  error?: string
  [field: string]: unknown
}

interface Telemetry {
  type: "telemetry"
  compact?: boolean
}

/**
 * Shared by the stepper and BLDC controllers: newline-delimited JSON commands, each acknowledged
 * by `id`, plus periodic telemetry. Motion needs a steady heartbeat from the host, so a crashed or
 * exited program stops the motor.
 */
export class MotorLink<T extends Telemetry> {
  /** Latest full telemetry. Compact motion frames are merged into the last full snapshot. */
  telemetry: T | null = null
  readonly link: SerialLink
  private nextId = 1
  private pending = new Map<number, { resolve: (ack: Ack) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private frames = new Listeners<T>()
  private closed = new Listeners<Error | undefined>()
  private beat: ReturnType<typeof setInterval> | undefined
  private ended = false

  constructor(link: SerialLink) {
    this.link = link
    onLines(link, (line) => this.receive(line))
    link.onClose((error) => {
      this.ended = true
      this.stopHeartbeat()
      for (const p of this.pending.values()) {
        clearTimeout(p.timer)
        p.reject(error ?? Error("Device disconnected."))
      }
      this.pending.clear()
      this.closed.emit(error)
    })
  }

  private receive(line: string): void {
    if (!line.startsWith("{")) return
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (msg.type === "ack") {
      const p = this.pending.get(msg.id as number)
      if (!p) return
      clearTimeout(p.timer)
      this.pending.delete(msg.id as number)
      if (msg.ok) p.resolve(msg as unknown as Ack)
      else p.reject(Error(String(msg.error || "Command rejected.")))
    } else if (msg.type === "telemetry") {
      const frame = (msg.compact ? { ...this.telemetry, ...msg } : msg) as unknown as T
      this.telemetry = frame
      this.frames.emit(frame)
    }
  }

  /** Sends a command and waits for the controller to acknowledge it. Rejects if it refuses. */
  send(cmd: string, fields: Record<string, unknown> = {}, timeoutMs = 2000): Promise<Ack> {
    if (this.ended) return Promise.reject(Error("Device disconnected."))
    const id = this.nextId++
    return new Promise<Ack>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(Error(`The controller did not acknowledge ${cmd}.`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.link.write(JSON.stringify({ cmd, id, ...fields }) + "\n").catch((error) => {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      })
    })
  }

  /** Renews the motion lease now and every 300 ms until `stopHeartbeat` or disconnect. */
  startHeartbeat(): void {
    const beat = () => void this.link.write('{"cmd":"heartbeat"}\n').catch(() => {})
    beat()
    this.beat ??= setInterval(beat, 300)
  }

  stopHeartbeat(): void {
    clearInterval(this.beat)
    this.beat = undefined
  }

  onTelemetry(listener: (telemetry: T) => void): () => void {
    return this.frames.add(listener)
  }

  onClose(listener: (error?: Error) => void): () => void {
    return this.closed.add(listener)
  }

  /** Resolves with the next telemetry frame that satisfies `match`. */
  nextTelemetry(match: (telemetry: T) => boolean = () => true, timeoutMs = 5000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer)
        offFrame()
        offClose()
      }
      const offFrame = this.frames.add((frame) => {
        if (!match(frame)) return
        done()
        resolve(frame)
      })
      const offClose = this.closed.add((error) => {
        done()
        reject(error ?? Error("Device disconnected."))
      })
      const timer = setTimeout(() => {
        done()
        reject(Error("Timed out waiting for telemetry."))
      }, timeoutMs)
    })
  }

  async close(): Promise<void> {
    this.stopHeartbeat()
    await this.link.close()
  }
}
