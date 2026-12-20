import { describe, expect, test } from "bun:test"
import { startSerial } from "../web/device-controls.js"
import { displayMemory } from "../web/display/memory.js"
import { distanceHistory } from "../web/distance/history.js"
import { DistanceSensor } from "../web/distance/sensor.js"

function makeFakeRoot() {
  const elements = new Map()
  const makeEl = (id, extra = {}) => {
    const el = {
      id,
      hidden: false,
      disabled: false,
      value: "",
      valueAsNumber: Number.NaN,
      textContent: "",
      scrollTop: 0,
      scrollHeight: 0,
      dataset: {},
      getContext: () => ({
        fillRect() {},
        clearRect() {},
        drawImage() {},
        getImageData: () => ({ data: new Uint8ClampedArray(4) }),
        createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
        putImageData() {},
      }),
      ...extra,
    }
    elements.set(id, el)
    return el
  }

  for (const id of [
    "screen",
    "log",
    "command",
    "send",
    "wifi-controls",
    "wifi-join",
    "wifi-ssid",
    "wifi-pass",
    "serial",
    "encoder",
    "detents",
    "push",
    "pot",
    "position",
    "raw",
    "meter",
    "buzzer",
    "rate-field",
    "rate-label",
    "rate",
    "duration",
    "play",
    "terminal",
    "display",
  ]) {
    makeEl(id)
  }

  const helpBtn = makeEl("help-btn", { dataset: { command: "help" } })
  return {
    elements,
    helpBtn,
    getElementById: (id) => elements.get(id),
    querySelector: () => helpBtn,
    querySelectorAll: () => [helpBtn],
  }
}

describe("startSerial (web/device-controls.js)", () => {
  test("rejects empty Wi-Fi SSID, refuses to send beep NaN, and detaches handlers on cleanup", async () => {
    const root = makeFakeRoot()
    const sent = []
    const serial = {
      kind: "esp32-motherboard",
      version: "2.0.0",
      write: async (cmd) => {
        sent.push(cmd)
      },
    }
    const frames = { enabled: false, persistent: false, pixels: null, ready: Promise.resolve() }
    const cleanup = startSerial(root, serial, () => {}, frames)

    // 1. Empty SSID must not send "wifi join \tpass"
    root.getElementById("wifi-ssid").value = ""
    root.getElementById("wifi-pass").value = "secret123"
    root.getElementById("wifi-join").onsubmit({ preventDefault() {} })
    expect(sent).toEqual([])

    // 2. Empty/NaN duration must not send "beep NaN"
    root.getElementById("duration").valueAsNumber = Number.NaN
    root.getElementById("rate").valueAsNumber = Number.NaN
    root.getElementById("play").onsubmit({ preventDefault() {} })
    expect(sent).toEqual([])

    // 3. Cleanup must clear s.onLine and form/button handlers
    cleanup()
    expect(serial.onLine).toBeNull()
    expect(root.getElementById("wifi-join").onsubmit).toBeNull()
    expect(root.getElementById("terminal").onsubmit).toBeNull()
    expect(root.getElementById("play").onsubmit).toBeNull()
    expect(root.helpBtn.onclick).toBeNull()
  })
})

describe("displayMemory (web/display/memory.js)", () => {
  test("returns a Promise from save() when disabled and safely handles IndexedDB tx.onerror", async () => {
    const prevIndexedDB = globalThis.indexedDB
    try {
      globalThis.indexedDB = {
        open() {
          const req = {}
          queueMicrotask(() => {
            const db = {
              objectStoreNames: { contains: () => true },
              createObjectStore() {
                throw new Error("should not recreate existing store")
              },
              transaction() {
                const tx = {
                  objectStore: () => ({
                    get: () => ({}),
                    put: () => ({}),
                    delete: () => ({}),
                  }),
                }
                queueMicrotask(() => {
                  tx.onerror?.()
                })
                return tx
              },
              close() {},
            }
            req.result = db
            req.onupgradeneeded?.()
            req.onsuccess?.()
          })
          return req
        },
      }

      const mem = displayMemory("card-1")
      await mem.ready
      expect(mem.persistent).toBe(false)

      await mem.setEnabled(false)
      const saveResult = mem.save(new Uint8Array(19200))
      expect(saveResult).toBeInstanceOf(Promise)
      await saveResult
    } finally {
      globalThis.indexedDB = prevIndexedDB
    }
  })
})

describe("distanceHistory (web/distance/history.js)", () => {
  test("ignores non-finite mm readings so Y-axis labels stay finite", () => {
    const prevWindow = globalThis.window
    const prevResizeObserver = globalThis.ResizeObserver
    const labels = []
    try {
      globalThis.window = { devicePixelRatio: 1 }
      globalThis.ResizeObserver = class {
        observe() {}
        disconnect() {}
      }
      const canvas = {
        clientWidth: 300,
        clientHeight: 150,
        width: 300,
        height: 150,
        getContext: () => ({
          setTransform() {},
          clearRect() {},
          fillText(text) {
            labels.push(text)
          },
          beginPath() {},
          moveTo() {},
          lineTo() {},
          stroke() {},
          fillRect() {},
        }),
      }
      const history = distanceHistory(canvas)
      history.add(100)
      labels.length = 0
      history.add(Number.NaN)
      history.add(Number.POSITIVE_INFINITY)
      history.dispose()

      expect(labels.some((l) => /^\d+$/.test(l))).toBe(true)
      expect(labels.some((l) => l.includes("NaN") || l.includes("Infinity"))).toBe(
        false,
      )
    } finally {
      globalThis.window = prevWindow
      globalThis.ResizeObserver = prevResizeObserver
    }
  })
})

describe("DistanceSensor (web/distance/sensor.js)", () => {
  test("rejects out-of-range CH341T I2C read counts and write lengths", async () => {
    const device = {
      transferOut: async (_ep, data) => ({ status: "ok", bytesWritten: data.length }),
      transferIn: async (_ep, len) => ({ status: "ok", data: new DataView(new ArrayBuffer(len)) }),
    }
    const sensor = new DistanceSensor(device)

    await expect(sensor.read(0x00, 0)).rejects.toThrow(RangeError)
    await expect(sensor.read(0x00, 33)).rejects.toThrow(RangeError)
    await expect(sensor.write(0x00, ...new Array(30).fill(0))).rejects.toThrow(
      RangeError,
    )
  })
})
