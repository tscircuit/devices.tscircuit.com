const switchLabels = {
  toggle: ["Off", "On"],
  limit: ["Pressed", "Released"],
  button: ["Released", "Pressed"]
}

export function isContactSwitch(kind) {
  return Object.hasOwn(switchLabels, kind)
}

async function readUsbSwitch(handle) {
  // CH340 modem status registers, with active-low CTS in bit 0.
  const result = await handle.controlTransferIn({
    requestType:"vendor", recipient:"device", request:0x95, value:0x0706, index:0
  }, 2)
  if (result.status !== "ok" || result.data?.byteLength !== 2) throw Error("Switch status read failed")
  return (result.data.getUint8(0) & 1) === 0
}

// The LED sinks current through DTR# (pin 13). CH340 modem control
// uses inverted bits, with DTR on bit 5 and RTS left deasserted.
async function setUsbLed(handle, on) {
  const result = await handle.controlTransferOut({
    requestType:"vendor", recipient:"device", request:0xa4, value:on ? 0xffdf : 0xffff, index:0
  })
  if (result.status !== "ok") throw Error("LED control failed")
}

export async function openSwitch(handle, kind, usb, detect) {
  if (!detect && !isContactSwitch(kind)) throw Error("Choose the connected switch type.")
  const readSwitch = usb ? () => readUsbSwitch(handle) : async () => (await handle.getSignals()).clearToSend
  if (usb) await handle.open()
  else await handle.open({baudRate:9600, flowControl:"none"})
  try {
    if (!usb) await handle.setSignals({dataTerminalReady:false})
    if (detect) kind = await detect(readSwitch)
    else await readSwitch()
  } catch (err) {
    await handle.close().catch(() => {})
    throw err
  }
  const session = {handle, readSwitch, kind, async close() {
    session.stopped = true
    await session.loop
    if (session.ledOn) await session.setLed(false).catch(() => {})
    await handle.close().catch(() => {})
  }}
  if (kind === "toggle") {
    session.setLed = usb ? on => setUsbLed(handle, on) : on => handle.setSignals({dataTerminalReady:on})
  }
  return session
}

function ledControls(root, session, settings, save, onChange) {
  const panel = root.getElementById("switch-led")
  const on = root.getElementById("led-on")
  const off = root.getElementById("led-off")
  const follow = root.getElementById("led-follow")
  const error = root.getElementById("led-error")
  panel.hidden = false
  error.textContent = ""
  follow.checked = settings.ledFollow ?? true
  let attempted
  function update() {
    on.disabled = off.disabled = follow.checked
    on.setAttribute("aria-pressed", String(!follow.checked && !!settings.ledManual))
    off.setAttribute("aria-pressed", String(!follow.checked && !settings.ledManual))
    attempted = undefined
  }
  function change(manual) {
    settings.ledManual = manual
    settings.ledFollow = follow.checked
    update()
    save()
    onChange?.()
  }
  on.onclick = () => change(true)
  off.onclick = () => change(false)
  follow.onchange = () => change(!!settings.ledManual)
  update()
  return async state => {
    const desired = follow.checked ? (session.contactUid ? "auto" : state) : !!settings.ledManual
    if (desired === undefined || desired === attempted) return
    attempted = desired
    try {
      await session.setLed(desired)
      session.ledOn = desired
      error.textContent = ""
    } catch {
      error.textContent = "Couldn’t set the LED. Try again or reconnect the switch."
    }
  }
}

// CH552E reports logical activity, including NC polarity and debounce.
// Leave follow mode on the MCU even while this page is connected.
function startNative(root, session, failed, settings, save) {
  const output = root.getElementById("switch-state")
  let pending, timer, heartbeat
  function finish(err) {
    clearTimeout(timer)
    if (pending) err ? pending.reject(err) : pending.resolve()
    pending = null
  }
  function expectState() {
    clearTimeout(heartbeat)
    heartbeat = setTimeout(() => { output.textContent = "No signal" }, 2500)
  }
  expectState()
  session.onLine = line => {
    if (line === "STATE 0" || line === "STATE 1") {
      expectState()
      const active = line === "STATE 1"
      output.textContent = session.kind === "toggle" ? (active ? "On" : "Off") : (active ? "Pressed" : "Released")
    } else if (pending && line === "OK led=" + pending.mode) finish()
    else if (line.startsWith("ERR ")) finish(Error(line))
  }
  session.setLed = value => new Promise((resolve, reject) => {
    const mode = value === "auto" ? value : value ? "on" : "off"
    pending = {mode, resolve, reject}
    timer = setTimeout(() => finish(Error("LED command timed out")), 1500)
    session.write("led " + mode).catch(finish)
  })
  root.getElementById("led-hint").textContent = "The board follows the lever even without a computer. Manual control lasts until disconnect."
  let stopped = false
  session.write("status").catch(failed)
  if (session.kind === "toggle") {
    // Serialize writes so each acknowledgement belongs to one setting.
    let queue = Promise.resolve()
    const send = ledControls(root, session, settings, save, update)
    function update() {
      queue = queue.then(() => { if (!stopped) return send() })
    }
    update()
  }
  return () => {
    stopped = true
    clearTimeout(heartbeat)
    session.onLine = () => {}
    finish(Error("Disconnected"))
    root.getElementById("toggle").hidden = true
  }
}

export function startSwitch(root, session, failed, settings, save) {
  const panel = root.getElementById("toggle")
  const output = root.getElementById("switch-state")
  root.getElementById("serial").hidden = true
  panel.hidden = false
  output.textContent = "Reading…"
  if (session.contactUid) return startNative(root, session, failed, settings, save)
  const syncLed = session.setLed && ledControls(root, session, settings, save)
  session.loop = (async () => {
    let candidate, since, stable
    while (!session.stopped) {
      const clearToSend = await session.readSwitch()
      if (session.stopped) break
      if (typeof clearToSend !== "boolean") throw Error("Switch signal unavailable")
      const now = performance.now()
      if (clearToSend !== candidate) {
        candidate = clearToSend
        since = now
      } else if (now - since >= 20) {
        stable = candidate
        const label = switchLabels[session.kind][Number(candidate)]
        if (output.textContent !== label) output.textContent = label
      }
      // Serialize LED writes with polling, even if controls change mid-transfer.
      if (syncLed) await syncLed(stable)
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  })().catch(err => { if (!session.stopped) queueMicrotask(() => failed(err)) })
  return () => { panel.hidden = true }
}
