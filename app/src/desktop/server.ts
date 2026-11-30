import { spawn } from "node:child_process"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { existsSync, readFileSync, statSync } from "node:fs"
import { createServer } from "node:http"
import type { IncomingMessage, Server, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { dirname, extname, join, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import type { DeviceManager } from "../lib/manager.ts"
import type { SerialLink } from "../lib/transport.ts"
import { Settings } from "./settings.ts"

const APP = "tscircuit Devices"
const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const UI = join(appRoot, "ui")
const TOKEN_HEADER = "x-tscircuit-devices"

export interface DesktopOptions {
  manager: DeviceManager
  /** Open the default browser. Default true. */
  open?: boolean
  /** Port for the devices site; the motor dashboards use the next one. Default 4780. */
  port?: number
  /** Folder holding the devices site (this repository's `web/`). */
  devicesDir?: string
  /** Folder holding the motorcontrol dashboards (`dist/` of tscircuit/motorcontrol). */
  motorcontrolDir?: string
  settingsFile?: string
  /** Quit when no browser tab has called in for this long. Off by default. */
  idleExitMs?: number
  log?: (text: string) => void
}

export interface Desktop {
  /** Address to open, carrying the secret a tab needs to reach USB. */
  url: string
  sites: { devices: string; motorcontrol: string | null }
  token: string
  /** Resolves when the app quits, from the page's Quit button, idleness or `close`. */
  closed: Promise<void>
  close(): Promise<void>
}

interface Site {
  name: "devices" | "motorcontrol"
  root: string | null
  origin: string
  port: number
  server: Server
}

interface Session {
  key: string
  link: SerialLink
  motor: boolean
  buffered: Uint8Array[]
  size: number
  reader: ServerResponse | null
  idle: ReturnType<typeof setTimeout> | undefined
}

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
  ".jpg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon", ".pdf": "application/pdf", ".txt": "text/plain; charset=utf-8",
  ".stl": "model/stl", ".step": "model/step", ".3mf": "model/3mf", ".bin": "application/octet-stream", ".uf2": "application/octet-stream",
  ".woff2": "font/woff2",
}

const siteDir = (...candidates: Array<string | undefined>) =>
  candidates.find((dir) => dir && existsSync(join(dir, "index.html"))) ?? null

/**
 * Serves the devices site and the motor dashboards on loopback, each on its own origin as on the
 * web, and gives their pages USB serial access through this process. Pages are the published
 * ones; a small script added to each replaces `navigator.serial` and connects devices by itself.
 */
export async function startDesktop(options: DesktopOptions): Promise<Desktop> {
  const { manager, log = () => {} } = options
  const settings = new Settings(options.settingsFile)
  settings.save()
  const base = options.port ?? 4780
  const launch = (origin: string) => `${origin}/#desktop=${settings.token}`

  if (await alreadyRunning(base)) {
    const url = launch(`http://127.0.0.1:${base}`)
    log(`${APP} is already running. Opening ${url.split("#")[0]}`)
    if (options.open !== false) openBrowser(url)
    return { url, sites: { devices: url.split("/#")[0]!, motorcontrol: null }, token: settings.token, closed: Promise.resolve(), close: async () => {} }
  }

  const sessions = new Map<string, Session>()
  let active = Date.now()
  let finish!: () => void
  const closed = new Promise<void>((resolve) => (finish = resolve))

  async function closeSession(key: string): Promise<void> {
    const session = sessions.get(key)
    if (!session) return
    sessions.delete(key)
    clearTimeout(session.idle)
    // The firmware also stops when the port closes. This makes the stop explicit.
    if (session.motor) await session.link.write('{"id":748,"cmd":"stop"}\n').catch(() => {})
    await session.link.close().catch(() => {})
    session.reader?.end()
  }

  const sites: Site[] = [
    { name: "devices", root: siteDir(options.devicesDir, resolve(appRoot, "..", "web"), join(appRoot, "sites", "devices")), origin: "", port: 0, server: createServer() },
    { name: "motorcontrol", root: siteDir(options.motorcontrolDir, process.env.TSCIRCUIT_MOTORCONTROL_DIR, join(appRoot, "sites", "motorcontrol")), origin: "", port: 0, server: createServer() },
  ]
  const [devices, motorcontrol] = sites as [Site, Site]

  function reply(res: ServerResponse, code: number, body: string | Uint8Array, type = "application/json", extra: Record<string, string> = {}): void {
    res.writeHead(code, {
      "Content-Type": type,
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
      ...extra,
    })
    res.end(body)
  }

  async function body(req: IncomingMessage, limit: number): Promise<Buffer> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > limit) throw Error("Request too large.")
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  }

  function authorized(req: IncomingMessage): boolean {
    const given = Buffer.from(String(req.headers[TOKEN_HEADER] ?? ""))
    const expected = Buffer.from(settings.token)
    const origin = req.headers.origin
    // The custom header cannot be sent across origins without a preflight this server never grants.
    return given.length === expected.length && timingSafeEqual(given, expected) && (origin === undefined ? req.method === "GET" : origin === "http://" + req.headers.host)
  }

  async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (!authorized(req)) return reply(res, 403, '{"error":"Open tscircuit Devices again to start a session."}')
    active = Date.now()
    const op = url.pathname.slice(5)
    const session = sessions.get(url.searchParams.get("key") ?? "")

    if (op === "read" && req.method === "GET") {
      if (!session) return reply(res, 404, '{"error":"Device disconnected."}')
      if (session.reader) return reply(res, 409, '{"error":"This connection is already being read."}')
      clearTimeout(session.idle)
      req.socket.setNoDelay(true)
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" })
      res.flushHeaders()
      for (const chunk of session.buffered.splice(0)) res.write(chunk)
      session.size = 0
      session.reader = res
      res.on("close", () => {
        if (session.reader !== res) return
        session.reader = null
        // A page may read again after cancelling. A closed tab never does.
        session.idle = setTimeout(() => void closeSession(session.key), 3000)
      })
      return
    }
    if (req.method !== "POST") return reply(res, 405, '{"error":"Unsupported method."}')

    try {
      if (op === "write") {
        if (!session) throw Error("Device disconnected.")
        const bytes = await body(req, 4 << 20)
        await session.link.write(bytes)
        return reply(res, 200, JSON.stringify({ result: bytes.length }))
      }
      const data = JSON.parse((await body(req, 65536)).toString() || "{}")
      reply(res, 200, JSON.stringify({ result: await command(op, data) }))
    } catch (error) {
      reply(res, 400, JSON.stringify({ error: (error as Error).message }))
    }
  }

  async function command(op: string, data: Record<string, unknown>): Promise<unknown> {
    if (op === "ping") return true
    if (op === "devices") {
      const found = await manager.scan()
      return {
        devices: found.map(({ path, label, key, busy, kind, family, id, version, name, board, vendorId, productId }) => ({
          path, label, key, busy, kind, family, id, version, name, board, vendorId, productId,
        })),
        auto: settings.auto,
        slots: settings.slots,
        sites: { devices: devices.origin, motorcontrol: motorcontrol.root ? motorcontrol.origin : null },
      }
    }
    if (op === "remember") {
      settings.remember(data.slot, data.device)
      return settings.slots
    }
    if (op === "auto") {
      settings.auto = data.enabled === true
      settings.save()
      return settings.auto
    }
    if (op === "open") {
      const device = manager.devices.find((d) => d.path === data.path)
      if (!device) throw Error("USB serial device is no longer available.")
      const baudRate = Number(data.baudRate) || 115200
      const link = await manager.openLink(device.path, { baudRate }).catch((error: Error) => {
        throw error.message === "This device is already open." ? Error("This device is in use in another tscircuit Devices tab.") : error
      })
      const session: Session = { key: randomBytes(15).toString("base64url"), link, motor: device.family === "motor", buffered: [], size: 0, reader: null, idle: undefined }
      link.onData((chunk) => {
        if (session.reader) session.reader.write(chunk)
        else if (session.size < 1 << 20) {
          session.buffered.push(chunk)
          session.size += chunk.length
        }
      })
      link.onClose((error) => {
        if (sessions.get(session.key) !== session) return
        sessions.delete(session.key)
        clearTimeout(session.idle)
        // An aborted stream is how the page learns the cable was pulled.
        if (error) session.reader?.destroy()
        else session.reader?.end()
      })
      session.idle = setTimeout(() => void closeSession(session.key), 10000)
      sessions.set(session.key, session)
      return session.key
    }
    const session = sessions.get(String(data.key ?? ""))
    if (op === "close") {
      if (session) await closeSession(session.key)
      return true
    }
    if (op === "signals") {
      if (!session) throw Error("Device disconnected.")
      if (data.set) {
        await session.link.setSignals(data.set as object)
        return true
      }
      return session.link.getSignals()
    }
    if (op === "quit") {
      setTimeout(() => void close(), 50)
      return true
    }
    throw Error("Unknown operation.")
  }

  function page(site: Site, req: IncomingMessage, res: ServerResponse, url: URL): void {
    let path: string
    try {
      path = decodeURIComponent(url.pathname)
    } catch {
      return reply(res, 400, "Bad request", "text/plain")
    }
    const ui = path.startsWith("/_desktop/")
    const root = ui ? UI : site.root
    if (!root) {
      return reply(res, 200, `<!doctype html><meta charset="utf-8"><title>${APP}</title><body style="font:16px system-ui;max-width:40rem;margin:4rem auto;padding:0 1rem"><h1>Motor dashboards are not installed</h1><p>Run <code>bun run sync-sites</code> in the app folder, or start the app with <code>--motorcontrol &lt;path to motorcontrol/dist&gt;</code>.</p>`, types[".html"])
    }
    let file = resolve(root, "." + (ui ? path.slice("/_desktop".length) : path))
    if (file !== root && !file.startsWith(root + sep)) return reply(res, 404, "Not found", "text/plain")
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html")
    if (!existsSync(file) && existsSync(file + ".html")) file += ".html"
    if (!existsSync(file)) {
      // The documentation is built at deploy time, so read it on the website.
      if (site.name === "devices" && path.startsWith("/docs")) return reply(res, 302, "", "text/plain", { Location: "https://devices.tscircuit.com" + path })
      return reply(res, 404, "Not found", "text/plain")
    }
    let content: Buffer | string = readFileSync(file)
    if (!ui && extname(file) === ".html") {
      const tags = `<script src="/_desktop/bridge.js" data-site="${site.name}"></script><script src="/_desktop/${site.name}.js"></script>`
      const html = content.toString()
      const head = /<head[^>]*>|<html[^>]*>|<!doctype[^>]*>/i.exec(html)
      const at = head ? head.index + head[0].length : 0
      content = html.slice(0, at) + tags + html.slice(at)
    }
    reply(res, 200, content, types[extname(file).toLowerCase()] ?? "application/octet-stream")
  }

  for (const site of sites) {
    site.server.on("request", (req, res) => {
      const host = req.headers.host
      // Refusing other names stops a web page from reaching this server through DNS rebinding.
      if (host !== `127.0.0.1:${site.port}` && host !== `localhost:${site.port}`) return reply(res, 403, "Forbidden", "text/plain")
      const url = new URL(req.url ?? "/", site.origin)
      if (url.pathname === "/_desktop/hello") return reply(res, 200, JSON.stringify({ app: APP }))
      if (url.pathname.startsWith("/api/")) return void api(req, res, url).catch(() => res.destroy())
      if (req.method !== "GET" && req.method !== "HEAD") return reply(res, 405, "Unsupported method", "text/plain")
      page(site, req, res, url)
    })
  }
  await listen(devices, base)
  await listen(motorcontrol, options.port === 0 ? 0 : devices.port + 1)

  const idle = options.idleExitMs
    ? setInterval(() => {
        if (Date.now() - active > options.idleExitMs!) void close()
      }, 1000)
    : undefined
  idle?.unref()

  let closing: Promise<void> | undefined
  function close(): Promise<void> {
    closing ??= (async () => {
      clearInterval(idle)
      await Promise.all([...sessions.keys()].map(closeSession))
      for (const site of sites) {
        site.server.close()
        site.server.closeAllConnections()
      }
      finish()
    })()
    return closing
  }

  const url = launch(devices.origin)
  log(`${APP} is running at ${devices.origin}`)
  log(motorcontrol.root ? `Motor dashboards at ${motorcontrol.origin}` : "Motor dashboards are not installed. Run: bun run sync-sites")
  if (options.open !== false) openBrowser(url)
  return { url, sites: { devices: devices.origin, motorcontrol: motorcontrol.root ? motorcontrol.origin : null }, token: settings.token, closed, close }
}

/** Binds to loopback only. A taken port falls back to any free one. */
function listen(site: Site, port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const attempt = (wanted: number) => {
      site.server.once("error", (error: NodeJS.ErrnoException) => (error.code === "EADDRINUSE" && wanted ? attempt(0) : reject(error)))
      site.server.listen(wanted, "127.0.0.1", () => {
        site.server.removeAllListeners("error")
        site.port = (site.server.address() as AddressInfo).port
        site.origin = `http://127.0.0.1:${site.port}`
        resolve()
      })
    }
    attempt(port)
  })
}

async function alreadyRunning(port: number): Promise<boolean> {
  if (!port) return false
  try {
    const response = await fetch(`http://127.0.0.1:${port}/_desktop/hello`, { signal: AbortSignal.timeout(500) })
    return ((await response.json()) as { app?: string }).app === APP
  } catch {
    return false
  }
}

function openBrowser(url: string): void {
  const [command, ...args] =
    process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["cmd", "/c", "start", "", url] : ["xdg-open", url]
  spawn(command!, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref()
}
