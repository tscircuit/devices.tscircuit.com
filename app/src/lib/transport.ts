/** A USB serial port the operating system reports, before anything has opened it. */
export interface PortInfo {
  path: string
  vendorId?: number
  productId?: number
  serialNumber?: string
  product?: string
  manufacturer?: string
}

export interface OutputSignals {
  dataTerminalReady?: boolean
  requestToSend?: boolean
}

export interface InputSignals {
  clearToSend: boolean
  dataSetReady: boolean
  dataCarrierDetect: boolean
}

/** An open serial connection. Every transport (Node, Web Serial, simulator) provides this. */
export interface SerialLink {
  readonly path: string
  write(data: Uint8Array | string): Promise<void>
  onData(listener: (chunk: Uint8Array) => void): () => void
  /** Called once, with an error when the connection was lost rather than closed. */
  onClose(listener: (error?: Error) => void): () => void
  setSignals(signals: OutputSignals): Promise<void>
  getSignals(): Promise<InputSignals>
  close(): Promise<void>
}

export interface SerialBackend {
  list(): Promise<PortInfo[]>
  open(path: string, options?: { baudRate?: number }): Promise<SerialLink>
}

export class Listeners<T> {
  private set = new Set<(value: T) => void>()

  add(listener: (value: T) => void): () => void {
    this.set.add(listener)
    return () => void this.set.delete(listener)
  }

  emit(value: T): void {
    for (const listener of [...this.set]) listener(value)
  }
}

/** Splits a link's bytes into lines. Overlong lines are dropped, as the firmware does. */
export function onLines(link: SerialLink, listener: (line: string) => void, maxLength = 16384): () => void {
  const decoder = new TextDecoder()
  let tail = ""
  return link.onData((chunk) => {
    tail += decoder.decode(chunk, { stream: true })
    const lines = tail.split("\n")
    tail = lines.pop() ?? ""
    if (tail.length > maxLength) tail = ""
    for (const line of lines) {
      const text = line.trimEnd()
      if (text) listener(text)
    }
  })
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Asserts DTR so the firmware sees a host. Adapters without modem lines are left as they are. */
export async function raiseDtr(link: SerialLink): Promise<void> {
  await link.setSignals({ dataTerminalReady: true, requestToSend: false }).catch(() => {})
}
