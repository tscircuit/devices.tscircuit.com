import {detectContact} from "./auto-detect.js"
import {isContactSwitch, openSwitch, startSwitch} from "./contact-switch.js"
import {DistanceSensor} from "./distance/sensor.js"
import {displayMemory} from "./display/memory.js"
import {identifySerial} from "./serial.js"
import {startRanging, startSerial} from "./device-controls.js"

const names = {
  "esp32-motherboard": "ESP32-S3 Wi-Fi USB Motherboard",
  motherboard: "RP2350 USB Motherboard",
  encoder: "Rotary encoder", potentiometer: "Potentiometer", distance: "Distance sensor", display: "Flex display",
  button: "Button", toggle: "Toggle Switch", limit: "Limit switch", buzzer: "Buzzer", resetter: "USB resetter"
}
const serialIds = {
  "esp32-motherboard": {usbVendorId: 0x1a86, usbProductId: 0x7523},
  motherboard: {usbVendorId: 0x1a86, usbProductId: 0x7523},
  toggle: {usbVendorId: 0x1a86, usbProductId: 0x7523},
  ch552: {usbVendorId: 0x1209, usbProductId: 0xc550},
  resetter: {usbVendorId: 0x2e8a, usbProductId: 0x000a}
}
const usbIds = {
  distance: {vendorId: 0x1a86, productId: 0x5512},
  toggle: {vendorId: 0x1a86, productId: 0x7523}
}
function usesUsb(kind) {
  return kind === "distance" || (isContactSwitch(kind) && /Mac/i.test(navigator.platform))
}
const autoPorts = [serialIds.toggle, serialIds.ch552, serialIds.resetter]
const autoUsb = [usbIds.distance, ...autoPorts.map(({usbVendorId,usbProductId}) =>
  ({vendorId:usbVendorId, productId:usbProductId}))]
const cards = new Map()
const claimed = new Set()
const closing = new WeakMap()
const remembered = new WeakMap()
const prefix = "tscircuit.device."
const el = id => document.getElementById(id)
const picker = el("picker")

function cardFor(saved) {
  if (saved.kind === "toggle") saved.name = saved.name.replace(/^Toggle switch(?=$| \d+$)/, names.toggle)
  const host = document.createElement("div")
  host.className = "device-card"
  const root = host.attachShadow({mode:"open"})
  root.append(el("card").content.cloneNode(true))
  const card = {saved, host, root}
  if (saved.kind === "display") card.frames = displayMemory(saved.id)
  cards.set(saved.id, card)
  root.getElementById("name").textContent = saved.name
  root.getElementById("reconnect").onclick = () => card.session ? disconnect(card) : choose(saved.kind, card)
  root.getElementById("remove").onclick = async () => {
    cards.delete(saved.id)
    localStorage.removeItem(prefix + saved.id)
    host.remove()
    el("empty").hidden = cards.size > 0
    await disconnect(card)
    await card.frames?.remove()
  }
  el("devices").append(host)
  el("empty").hidden = true
  return card
}

async function disconnect(card, error) {
  const s = card.session
  if (!s) return
  card.session = null
  card.cleanup?.()
  card.cleanup = null
  card.root.getElementById("live").hidden = true
  const button = card.root.getElementById("reconnect")
  button.disabled = true
  const closed = s.close()
  closing.set(s.handle, closed)
  try { await closed } finally {
    closing.delete(s.handle)
    claimed.delete(s.handle)
    if (!card.session) {
      button.disabled = false
      button.textContent = "Connect"
      card.root.getElementById("state").textContent = error ? "Disconnected · " + error.message : "Disconnected"
    }
  }
}

async function openDevice(handle, usb, requested, detect) {
  if (!usb) {
    const info = handle.getInfo()
    const shared = info.usbVendorId === serialIds.toggle.usbVendorId && info.usbProductId === serialIds.toggle.usbProductId
    if (isContactSwitch(requested) && shared) return openSwitch(handle, requested, false)
    try {
      return Object.assign(await identifySerial(handle), {handle})
    } catch (err) {
      // A shared USB ID also covers motherboards. Only a missing serial
      // identity warrants testing CTS, never a permission or I/O failure.
      if (!detect || !shared || err.name !== "TimeoutError") throw err
      return openSwitch(handle, undefined, false, detect)
    }
  }
  if (handle.vendorId === usbIds.toggle.vendorId && handle.productId === usbIds.toggle.productId) return openSwitch(handle, requested, true, detect)
  await handle.open()
  try {
    await handle.selectConfiguration(1)
    await handle.claimInterface(0)
    const sensor = new DistanceSensor(handle)
    await sensor.initialize()
    const s = {handle, sensor, kind:"distance", async close() {
      s.stopped = true
      await s.loop
      await handle.close().catch(() => {})
    }}
    return s
  } catch (err) {
    await handle.close().catch(() => {})
    throw err
  }
}

async function attach(handle, usb, {requested, target, detect, restoring = false} = {}) {
  // Chrome may reuse the serial handle before its previous reader has shut down.
  if (closing.has(handle)) await closing.get(handle)
  if (claimed.has(handle)) {
    if (!restoring) el("notice").textContent = "That device is already connected or connecting."
    return
  }
  claimed.add(handle)
  let session, attached = false
  try {
    session = await openDevice(handle, usb, requested, detect)
    const kind = session.kind
    if (!Object.hasOwn(names, kind)) throw Error("Unrecognized device identity.")
    if (requested && requested !== kind) throw Error("Selected " + names[kind] + ". Choose " + names[requested] + " instead.")
    if (target && !cards.has(target.saved.id)) return
    // A USB handle (and even the serial string "CH55x") can be reused
    // for a different board. Paired displays and switches must match their factory ID.
    const previous = cards.get(remembered.get(handle))
    const matches = [...cards.values()].filter(c => c.saved.kind === kind)
    const contact = isContactSwitch(kind)
    const paired = session.contactUid ? matches.find(c => c.saved.contactUid === session.contactUid)
      : session.displayUid && matches.find(c => c.saved.displayUid === session.displayUid)
    if (contact && target && target.saved.contactUid !== session.contactUid)
      throw Error("This switch belongs to a different card. Use Add device to pair it.")
    if (session.contactUid && restoring && !paired) return
    if (target && ((paired && paired !== target) ||
        (target.saved.displayUid && target.saved.displayUid !== session.displayUid))) {
      throw Error("That device belongs to a different card. Use its card or Add device.")
    }
    let card = target || paired
    if (!card && previous?.saved.kind === kind && previous.saved.displayUid === session.displayUid && previous.saved.contactUid === session.contactUid) card = previous
    if (restoring && !card) {
      // Never guess between legacy cards without a unique ID.
      const available = matches.filter(c => !c.saved.displayUid && !c.saved.contactUid)
      if (available.length !== 1) {
        if (kind === "display" && matches.length) {
          el("notice").textContent = available.length ? "Choose Connect on the matching display card." :
            "This display has no matching card. Choose Add device to pair it."
        }
        return
      }
      card = available[0]
    }
    if (card?.session || session.ended) return
    if (!card) {
      const taken = new Set([...cards.values()].map(c => c.saved.name))
      let name = names[kind]
      for (let i = 2; taken.has(name); i++) name = names[kind] + " " + i
      const saved = {id:crypto.randomUUID(), kind, name}
      if (session.contactUid) saved.contactUid = session.contactUid
      localStorage.setItem(prefix + saved.id, JSON.stringify(saved))
      card = cardFor(saved)
    }
    if (session.displayUid && !card.saved.displayUid) {
      // A legacy frame has no factory ID. Never move it to a different board.
      await card.frames.ready
      if (!cards.has(card.saved.id) || card.session || session.ended) return
      if (card.frames.pixels) {
        el("notice").textContent = "This card has an image from an unidentified board. Choose Add device to pair the new display."
        return
      }
      card.saved.displayUid = session.displayUid
      localStorage.setItem(prefix + card.saved.id, JSON.stringify(card.saved))
    }
    remembered.set(handle, card.saved.id)
    card.session = session
    const failed = err => { if (card.session === session) void disconnect(card, err) }
    session.onEnd = failed
    const r = card.root
    r.getElementById("state").textContent = session.version ? "Connected · Firmware " + session.version : "Connected"
    r.getElementById("reconnect").textContent = "Disconnect"
    r.getElementById("reconnect").disabled = false
    r.getElementById("live").hidden = false
    if (isContactSwitch(kind)) {
      if (session.contactUid) r.getElementById("state").textContent += " · " + session.contactUid
      const save = () => localStorage.setItem(prefix + card.saved.id, JSON.stringify(card.saved))
      card.cleanup = startSwitch(r, session, failed, card.saved, save)
    } else {
      card.cleanup = kind === "distance" ? startRanging(r,session,failed) : startSerial(r,session,failed,card.frames)
    }
    attached = true
  } finally {
    if (!attached) {
      if (session) await session.close()
      claimed.delete(handle)
    }
  }
}

function reportError(err) {
  if (!["NotFoundError","AbortError"].includes(err.name)) el("notice").textContent = err.message
}

async function detectSerial(port, detect, requested, target) {
  el("notice").textContent = "Checking the device ID…"
  try {
    await attach(port, false, {detect, requested, target})
  } finally {
    if (el("notice").textContent === "Checking the device ID…") el("notice").textContent = ""
  }
}

async function autoDetect() {
  picker.close()
  el("notice").textContent = ""
  try {
    // macOS needs WebUSB to read CTS reliably. Other platforms can query
    // the serial identity and sample CTS through one Web Serial grant.
    if (!usesUsb("toggle") && navigator.serial) {
      const port = await navigator.serial.requestPort({filters:autoPorts})
      return await detectSerial(port, read => detectContact(read, names))
    }
    if (!navigator.usb) throw Error("Use desktop Chrome or Edge to connect a USB device.")
    const device = await navigator.usb.requestDevice({filters:autoUsb})
    const portId = autoPorts.find(id => id.usbVendorId === device.vendorId && id.usbProductId === device.productId)
    if (device.vendorId === usbIds.distance.vendorId && device.productId === usbIds.distance.productId)
      return await attach(device, true)
    if (!portId) throw Error("Unsupported USB device.")
    const request = () => navigator.serial.requestPort({filters:[portId]}).catch(reportError)
    if (portId === serialIds.toggle) {
      // Request permission in the click handler, then wait for the USB
      // handle to close before opening the selected serial port.
      let pending
      const check = navigator.serial && (() => { pending = request() })
      try {
        await attach(device, true, {detect:read => detectContact(read, names, check)})
      } catch (err) {
        if (!pending || err.name !== "AbortError") throw err
        const port = await pending
        if (port) await detectSerial(port)
      }
      return
    }
    requestCdc(portId)
  } catch (err) { reportError(err) }
}

el("auto-detect").onclick = autoDetect

// WebUSB permission alone cannot open the CDC serial port.
function requestCdc(portId, requested, target) {
  if (!navigator.serial) throw Error("Use desktop Chrome or Edge to read the serial ID.")
  const dialog = el("serial-permission")
  el("serial-continue").onclick = async () => {
    dialog.close()
    try {
      const port = await navigator.serial.requestPort({filters:[portId]})
      await detectSerial(port, undefined, requested, target)
    } catch (err) { reportError(err) }
  }
  dialog.showModal()
}

async function choose(kind, target) {
  picker.close()
  el("notice").textContent = ""
  const usb = !target?.saved.contactUid && usesUsb(kind)
  try {
    if (!(usb ? navigator.usb : navigator.serial)) throw Error("Open this page in desktop Chrome or Edge to connect this device.")
    const filterKind = isContactSwitch(kind) ? "toggle" : kind
    const contacts = isContactSwitch(kind) && !target
    const handle = usb ? await navigator.usb.requestDevice({filters:contacts ?
      [usbIds.toggle, {vendorId:serialIds.ch552.usbVendorId,productId:serialIds.ch552.usbProductId}] : [usbIds[filterKind]]}) :
      await navigator.serial.requestPort({filters:contacts ? [serialIds.toggle, serialIds.ch552] :
        [target?.saved.contactUid ? serialIds.ch552 : serialIds[filterKind] ?? serialIds.ch552]})
    if (usb && contacts && handle.vendorId === serialIds.ch552.usbVendorId && handle.productId === serialIds.ch552.usbProductId)
      return requestCdc(serialIds.ch552, kind, target)
    await attach(handle, usb, {requested:kind, target})
  } catch (err) { if (err.name !== "NotFoundError") el("notice").textContent = err.message }
}

for (const [kind, name] of Object.entries(names)) {
  const choice = document.createElement("button")
  choice.textContent = name
  choice.onclick = () => choose(kind)
  el("choices").append(choice)
}
el("add").onclick = () => picker.showModal()
for (const key of Object.keys(localStorage).filter(k => k.startsWith(prefix))) {
  try {
    const saved = JSON.parse(localStorage.getItem(key))
    if (key === prefix + saved.id && Object.hasOwn(names,saved.kind) && typeof saved.name === "string") cardFor(saved)
  } catch {}
}

async function restore(handle, usb) {
  const info = usb ? handle : handle.getInfo()
  // These switches share an identifier. Only restore a handle paired in this page.
  const switchHandle = usb
    ? info.vendorId === usbIds.toggle.vendorId && info.productId === usbIds.toggle.productId
    : info.usbVendorId === serialIds.toggle.usbVendorId && info.usbProductId === serialIds.toggle.usbProductId
  if (switchHandle) {
    const target = cards.get(remembered.get(handle))
    if (target && (isContactSwitch(target.saved.kind) || ["motherboard", "esp32-motherboard"].includes(target.saved.kind)) && !target.session && usesUsb(target.saved.kind) === usb)
      await attach(handle, usb, {requested:target.saved.kind, target, restoring:true}).catch(() => {})
    return
  }
  const possible = [...cards.values()].some(c => {
    if (c.session) return false
    if (isContactSwitch(c.saved.kind)) return !usb && c.saved.contactUid &&
      info.usbVendorId === serialIds.ch552.usbVendorId && info.usbProductId === serialIds.ch552.usbProductId
    if (usesUsb(c.saved.kind) !== usb) return false
    if (usb) return info.vendorId === usbIds[c.saved.kind].vendorId && info.productId === usbIds[c.saved.kind].productId
    const id = serialIds[c.saved.kind] ?? serialIds.ch552
    return c.saved.kind !== "distance" && info.usbVendorId === id.usbVendorId && info.usbProductId === id.usbProductId
  })
  if (possible) await attach(handle, usb, {restoring:true}).catch(() => {})
}
for (const [api, usb] of [[navigator.serial,false],[navigator.usb,true]]) {
  if (!api) continue
  api.addEventListener("connect", e => restore(usb ? e.device : e.target, usb))
  api.addEventListener("disconnect", e => {
    const handle = usb ? e.device : e.target
    const card = cards.get(remembered.get(handle))
    if (card?.session?.handle === handle) void disconnect(card)
  })
  const authorized = usb ? api.getDevices() : api.getPorts()
  authorized.then(handles => Promise.all(handles.map(h => restore(h,usb)))).catch(() => {})
}
if (new URLSearchParams(location.search).get("add") === "distance") picker.showModal()
