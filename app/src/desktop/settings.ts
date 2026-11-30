import { randomBytes } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export function defaultSettingsFile(): string {
  if (process.env.TSCIRCUIT_DEVICES_SETTINGS) return process.env.TSCIRCUIT_DEVICES_SETTINGS
  const base =
    process.platform === "darwin"
      ? join(homedir(), "Library", "Application Support")
      : process.platform === "win32"
        ? (process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"))
        : (process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"))
  return join(base, "tscircuit Devices", "settings.json")
}

/**
 * What the app remembers between launches: whether to connect automatically, which controller
 * each motor dashboard used last, and the secret that browser tabs present to reach USB.
 */
export class Settings {
  auto = true
  slots: Record<string, string> = {}
  token = randomBytes(24).toString("base64url")
  private file: string

  constructor(file = defaultSettingsFile()) {
    this.file = file
    try {
      const saved = JSON.parse(readFileSync(file, "utf8"))
      this.auto = saved.auto !== false
      if (typeof saved.token === "string" && saved.token.length >= 32) this.token = saved.token
      for (const [slot, device] of Object.entries(saved.slots ?? {})) if (typeof device === "string") this.slots[slot] = device
    } catch {}
  }

  save(): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const draft = this.file + ".new"
    writeFileSync(draft, JSON.stringify({ auto: this.auto, slots: this.slots, token: this.token }, null, 1), { mode: 0o600 })
    chmodSync(draft, 0o600)
    renameSync(draft, this.file)
  }

  /** Records which controller a dashboard connection uses. One controller holds one gantry axis. */
  remember(slot: unknown, device: unknown): void {
    if (typeof slot !== "string" || typeof device !== "string" || !device || device.length > 64 || !/^[a-z0-9-]{1,32}:[A-Za-z0-9]{0,8}$/.test(slot))
      throw Error("Unknown dashboard connection.")
    const group = slot.split(":")[0] + ":"
    for (const [key, value] of Object.entries(this.slots)) if (key === slot || (key.startsWith(group) && value === device)) delete this.slots[key]
    for (const key of Object.keys(this.slots).slice(0, Math.max(0, Object.keys(this.slots).length - 63))) delete this.slots[key]
    this.slots[slot] = device
    this.save()
  }
}
