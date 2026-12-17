import {isContactSwitch} from "./contact-switch.js"
const encoder = new TextEncoder()
export async function identifySerial(port) {
  await port.open({baudRate: 115200})
  let reader, writer, failIdentity, closing
  const session = {port, onLine() {}, onEnd() {}}
  async function close() {
    if (!closing) closing = (async () => {
      if (session.contactUid) await port.setSignals({dataTerminalReady:false}).catch(() => {})
      try { await reader?.cancel() } catch {}
      await session.readTask
      writer?.releaseLock()
      await port.close().catch(() => {})
    })()
    return closing
  }
  async function query(command, pattern) {
    let timer
    try {
      const reply = new Promise((resolve,reject) => {
        failIdentity = reject
        session.onLine = line => {
          const match = pattern.exec(line)
          if (match) resolve(match)
        }
        timer = setTimeout(() => reject(new DOMException("No device identity received.", "TimeoutError")), 2500)
      })
      const [match] = await Promise.all([reply, session.write(command)])
      return match
    } finally {
      clearTimeout(timer)
      failIdentity = null
      session.onLine = () => {}
    }
  }
  session.close = close
  try {
    await port.setSignals({dataTerminalReady: true})
    reader = port.readable.getReader()
    writer = port.writable.getWriter()
    session.write = value => writer.write(typeof value === "string" ? encoder.encode(value + "\n") : value)
    session.readTask = (async () => {
      const decoder = new TextDecoder()
      let tail = "", error
      try {
        while (true) {
          const {value, done} = await reader.read()
          if (done) break
          tail += decoder.decode(value,{stream:true})
          const lines = tail.split("\n")
          tail = lines.pop().slice(-2048)
          for (const raw of lines) session.onLine(raw.trimEnd())
        }
      } catch (err) { error = err }
      finally {
        reader.releaseLock()
        session.ended = true
        failIdentity?.(error || Error("Port disconnected."))
        session.onEnd(error)
      }
    })()
    const [,kind,version] = await query("id", /^DEVICE tscircuit ([\w-]+) ([\w.-]+)$/)
    const [major,minor] = version.split(".").map(Number)
    const contact = isContactSwitch(kind)
    if (contact || (kind === "display" && (major > 1 || major === 1 && minor >= 2))) {
      const [,uid] = await query("uid", /^UID ([0-9A-F]{8})$/)
      if (uid === "00000000" || uid === "FFFFFFFF")
        throw Error(contact ? "Invalid switch ID." : "Invalid display ID.")
      if (contact) session.contactUid = uid
      else session.displayUid = uid
    }
    return Object.assign(session, {kind, version})
  } catch (err) {
    await close()
    throw err
  }
}
