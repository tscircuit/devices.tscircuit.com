// Copies the sites the desktop app serves into app/sites/: the devices site from this repository
// and the motor dashboards from a pinned commit of tscircuit/motorcontrol.
//
//   node scripts/sync-sites.ts [motorcontrol commit or branch]
import { execFileSync } from "node:child_process"
import { cpSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const MOTORCONTROL_REF = "73542393b2bdec1e0e8772adab5c13cb0a07c525"

const app = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const sites = join(app, "sites")
const ref = process.argv[2] ?? process.env.MOTORCONTROL_REF ?? MOTORCONTROL_REF

rmSync(sites, { recursive: true, force: true })
cpSync(resolve(app, "..", "web"), join(sites, "devices"), { recursive: true, filter: (source) => !source.endsWith("/web/docs") })
console.log("Copied the devices site.")

const response = await fetch(`https://codeload.github.com/tscircuit/motorcontrol/tar.gz/${ref}`)
if (!response.ok) throw Error(`Could not download motorcontrol at ${ref}: HTTP ${response.status}`)
const work = mkdtempSync(join(tmpdir(), "motorcontrol-"))
try {
  writeFileSync(join(work, "source.tgz"), Buffer.from(await response.arrayBuffer()))
  // Only dist/ is unpacked. Wildcards cover the commit-named top folder.
  execFileSync("tar", ["-xzf", "source.tgz", "--strip-components=1", "--wildcards", "*/dist"].filter((arg) => process.platform === "linux" || arg !== "--wildcards"), { cwd: work })
  renameSync(join(work, "dist"), join(sites, "motorcontrol"))
} finally {
  rmSync(work, { recursive: true, force: true })
}
writeFileSync(join(sites, "motorcontrol.ref"), ref + "\n")
console.log(`Installed the motor dashboards from tscircuit/motorcontrol@${ref.slice(0, 12)}.`)
