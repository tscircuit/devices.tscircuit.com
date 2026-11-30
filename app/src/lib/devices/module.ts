import { Listeners, onLines, raiseDtr } from "../transport.ts"
import type { SerialLink } from "../transport.ts"
import { parseIdentity } from "../identify.ts"
import type { Identity } from "../identify.ts"

/**
 * A tscircuit USB module with a text console: one command per line, one reply line per command
 * (`OK …`, `ERR …`, or data). Some modules also stream JSON readings between replies.
 */
export class ModuleDevice {
  readonly link: SerialLink
  kind = "unknown"
  version = ""
  private waiting: Array<{ resolve: (line: string) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }> = []
  private lines = new Listeners<string>()
  private readings = new Listeners<Record<string, unknown>>()
  private closed = new Listeners<Error | undefined>()
  private ended = false

  constructor(link: SerialLink) {
    this.link = link
    onLines(link, (line) => this.receive(line))
    link.onClose((error) => {
      this.ended = true
      for (const w of this.waiting.splice(0)) {
        clearTimeout(w.timer)
        w.reject(error ?? Error("Device disconnected."))
      }
      this.closed.emit(error)
    })
  }

  /** Takes an open link, asks the module what it is and returns the matching class. */
  static async attach(link: SerialLink): Promise<ModuleDevice> {
    try {
      await raiseDtr(link)
      // A streaming module may be mid-line when the port opens, so match the reply by its form.
      const identity = await new Promise<Identity>((resolve, reject) => {
        const off = onLines(link, (line) => {
          const found = parseIdentity(line)
          if (found?.family !== "module") return
          clearTimeout(timer)
          off()
          resolve(found)
        })
        const timer = setTimeout(() => {
          off()
          reject(Error("No device identity received."))
        }, 2500)
        link.write("id\n").catch(reject)
      })
      const device = new (moduleClasses[identity.kind] ?? ModuleDevice)(link)
      device.kind = identity.kind
      device.version = identity.version ?? ""
      return device
    } catch (error) {
      await link.close()
      throw error
    }
  }

  private receive(line: string): void {
    this.lines.emit(line)
    if (line.startsWith("{")) {
      try {
        this.readings.emit(JSON.parse(line))
      } catch {}
      return
    }
    const next = this.waiting.shift()
    if (!next) return
    clearTimeout(next.timer)
    if (line.startsWith("ERR")) next.reject(Error(line.slice(3).trim() || "Command failed."))
    else next.resolve(line)
  }

  /** Sends one console command and resolves with its reply line. Rejects on an `ERR` reply. */
  send(command: string, timeoutMs = 2000): Promise<string> {
    if (this.ended) return Promise.reject(Error("Device disconnected."))
    return new Promise<string>((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiting.splice(this.waiting.indexOf(entry), 1)
          reject(Error(`No reply to "${command}".`))
        }, timeoutMs),
      }
      this.waiting.push(entry)
      this.link.write(command + "\n").catch((error) => {
        clearTimeout(entry.timer)
        this.waiting.splice(this.waiting.indexOf(entry), 1)
        reject(error)
      })
    })
  }

  /** Every line the module prints, replies and readings included. */
  onLine(listener: (line: string) => void): () => void {
    return this.lines.add(listener)
  }

  /** Streamed JSON readings, such as encoder detents or the potentiometer position. */
  onReading(listener: (reading: Record<string, unknown>) => void): () => void {
    return this.readings.add(listener)
  }

  onClose(listener: (error?: Error) => void): () => void {
    return this.closed.add(listener)
  }

  help(): Promise<string> {
    return this.send("help")
  }

  status(): Promise<string> {
    return this.send("status")
  }

  async setLed(on: boolean): Promise<void> {
    await this.send(on ? "led on" : "led off")
  }

  close(): Promise<void> {
    return this.link.close()
  }
}

export class Buzzer extends ModuleDevice {
  /** Sounds for 0 to 10000 ms. The module times the beep itself. */
  async beep(durationMs = 250): Promise<void> {
    await this.send(`beep ${durationMs}`)
  }

  /** 20 to 4000 Hz for 1 to 10000 ms. Needs buzzer firmware 2.0.0 or later. */
  async tone(hz: number, durationMs: number): Promise<void> {
    await this.send(`tone ${hz} ${durationMs}`)
  }

  async stop(): Promise<void> {
    await this.send("stop")
  }
}

export interface ResetterStatus {
  /** Whether the downstream port is powered. */
  output: boolean
  inputVolts: number
  outputVolts: number
}

export class UsbResetter extends ModuleDevice {
  private parse(reply: string): ResetterStatus {
    const match = /^OK out=(\w+) vin=([\d.]+) vout=([\d.]+)/.exec(reply)
    if (!match) throw Error("Unexpected resetter reply: " + reply)
    return { output: match[1] === "on", inputVolts: Number(match[2]), outputVolts: Number(match[3]) }
  }

  async power(): Promise<ResetterStatus> {
    return this.parse(await this.send("status"))
  }

  async on(): Promise<void> {
    await this.send("on")
  }

  async off(): Promise<void> {
    await this.send("off")
  }

  /** Cuts downstream power for 0.01 to 60 seconds. The board restores it on its own timer. */
  async cycle(seconds = 1): Promise<void> {
    await this.send(`cycle ${seconds}`)
  }
}

export interface EncoderReading {
  /** Signed detents since the module powered up. */
  detents: number
  pressed: boolean
}

export class RotaryEncoder extends ModuleDevice {
  reading: EncoderReading | null = null

  onChange(listener: (reading: EncoderReading) => void): () => void {
    return this.onReading((v) => {
      if (v.module !== "dial" || !Number.isInteger(v.count)) return
      const reading = { detents: (v.count as number) | 0, pressed: v.pressed === 1 }
      if (reading.detents === this.reading?.detents && reading.pressed === this.reading.pressed) return
      this.reading = reading
      listener(reading)
    })
  }
}

export interface PotentiometerReading {
  raw: number
  /** 0 to 100. */
  percent: number
}

export class Potentiometer extends ModuleDevice {
  reading: PotentiometerReading | null = null

  onChange(listener: (reading: PotentiometerReading) => void): () => void {
    return this.onReading((v) => {
      if (v.module !== "position" || !Number.isInteger(v.raw)) return
      const raw = v.raw as number
      if (raw === this.reading?.raw) return
      this.reading = { raw, percent: Math.round((raw * 100) / Number(v.max ?? 255)) }
      listener(this.reading)
    })
  }
}

export const moduleClasses: Record<string, typeof ModuleDevice> = {
  buzzer: Buzzer,
  resetter: UsbResetter,
  encoder: RotaryEncoder,
  potentiometer: Potentiometer,
}
