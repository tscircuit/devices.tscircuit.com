import { Listeners } from "./transport.ts"
import type { InputSignals, OutputSignals, PortInfo, SerialBackend, SerialLink } from "./transport.ts"

const hex = (value?: string) => (value ? Number.parseInt(value, 16) : undefined)

/** Serial ports through the `serialport` package. Needs Node; the package does not load in Bun. */
export class NodeSerialBackend implements SerialBackend {
  async list(): Promise<PortInfo[]> {
    const { SerialPort } = await import("serialport")
    const ports = await SerialPort.list()
    return ports
      .map((p) => ({
        path: p.path,
        vendorId: hex(p.vendorId),
        productId: hex(p.productId),
        serialNumber: p.serialNumber || undefined,
        product: (p as { friendlyName?: string }).friendlyName,
        manufacturer: p.manufacturer || undefined,
      }))
      .filter((p) => p.vendorId !== undefined)
  }

  async open(path: string, { baudRate = 115200 } = {}): Promise<SerialLink> {
    const { SerialPort } = await import("serialport")
    const port = new SerialPort({ path, baudRate, autoOpen: false })
    await new Promise<void>((resolve, reject) => port.open((error) => (error ? reject(busy(error, path)) : resolve())))
    const data = new Listeners<Uint8Array>()
    const closed = new Listeners<Error | undefined>()
    let failure: Error | undefined
    let ended = false
    port.on("data", (chunk: Buffer) => data.emit(chunk))
    port.on("error", (error: Error) => {
      failure = error
    })
    port.on("close", (error?: Error | null) => {
      ended = true
      closed.emit(error ?? failure)
    })
    return {
      path,
      write: (bytes) =>
        new Promise<void>((resolve, reject) => {
          if (ended) return reject(Error("Device disconnected."))
          port.write(bytes, (error) => (error ? reject(error) : port.drain((e) => (e ? reject(e) : resolve()))))
        }),
      onData: (listener) => data.add(listener),
      onClose: (listener) => closed.add(listener),
      setSignals: ({ dataTerminalReady, requestToSend }: OutputSignals) =>
        new Promise<void>((resolve, reject) =>
          port.set(
            { ...(dataTerminalReady === undefined ? {} : { dtr: dataTerminalReady }), ...(requestToSend === undefined ? {} : { rts: requestToSend }) },
            (error) => (error ? reject(error) : resolve()),
          ),
        ),
      getSignals: () =>
        new Promise<InputSignals>((resolve, reject) =>
          port.get((error, status) =>
            error || !status
              ? reject(error ?? Error("No modem status."))
              : resolve({ clearToSend: status.cts, dataSetReady: status.dsr, dataCarrierDetect: status.dcd }),
          ),
        ),
      close: () => new Promise<void>((resolve) => (ended ? resolve() : port.close(() => resolve()))),
    }
  }
}

function busy(error: Error, path: string): Error {
  return /lock|busy|access denied|temporarily unavailable/i.test(error.message)
    ? Error(`${path} is in use by another program. Close it there, or quit tscircuit Devices, and try again.`)
    : error
}
