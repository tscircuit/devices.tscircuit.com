# tscircuit Devices

One package with three ways to use tscircuit USB hardware from a computer:

- **Desktop app.** The same pages as [devices.tscircuit.com](https://devices.tscircuit.com) and [motorcontrol.tscircuit.com](https://motorcontrol.tscircuit.com), with devices connected for you instead of picked in a browser dialog.
- **CLI.** `tscircuit-devices` lists devices and runs them from a terminal or a script.
- **Library.** `@tscircuit/devices` gives typed clients for building your own application.

All three share one implementation of device discovery and of each device's serial protocol.

It covers the stepper and BLDC motor controllers, and the modules that answer `id` over USB serial: buzzer, USB resetter, rotary encoder, potentiometer, flex display and the motherboards.

## Run it

Requires Node 22.18 or later. The serial driver does not load in Bun, so Bun is used only for installing and testing.

```sh
cd app
bun install
bun run sync-sites          # installs the motor dashboards from tscircuit/motorcontrol
bun run app                 # opens the desktop app in your browser
```

No hardware at hand? Add simulated devices to any command:

```sh
bun run app -- --simulate "stepper:X axis,stepper:Y axis,bldc,buzzer,encoder,resetter"
```

## Desktop app

`tscircuit-devices app` serves both sites from this computer and opens your default browser. Any browser works, because USB is handled by the app and not by Web Serial.

- **Modules** get a card on the devices page as soon as they are plugged in, already connected. A card is tied to its board, so two boards of one kind keep their own cards.
- **Motor controllers** are listed on the devices page with links to their dashboards. Motor bench, Single motor and Single BLDC connect to the only free controller of their kind, or to the one used last.
- **Gantry pages never guess an axis**, because each axis carries its own limits. Choose **Connect X**, **Y** and **Z** once. The assignment is saved by controller ID and restored on every later launch.
- **Disconnect** stays disconnected until you choose **Connect** again or replug the cable.
- Untick **Connect automatically** in the footer to select devices by hand.

The devices site listens on `127.0.0.1:4780` and the motor dashboards on `4781` (`--port` changes the first). Fixed ports keep each page's saved state between launches. Launching the app again opens a tab on the running one. Settings live in `settings.json` under `~/Library/Application Support/tscircuit Devices`, `%APPDATA%\tscircuit Devices` or `~/.config/tscircuit Devices`.

### What it opens without asking

To learn what a device is, the app opens each newly attached port once:

| USB ID | What happens |
| --- | --- |
| `2e8a:000a`, `2e8a:0005` (Pico) | Listens for motor telemetry and writes nothing. If the device stays silent for 0.7 s, sends `id` once. |
| `1209:c550` (CH552 modules) | Sends `id` once. |
| anything else, including CH340 bridges | Never opened unless you select it. Opening a CH340 resets many unrelated development boards. |

A device held by another program is retried later. Only pages served by the app can reach USB: requests need the per-install secret the app puts in the launch address, and the app answers only to its own loopback addresses.

### Not in the desktop app yet

- **Firmware updates.** Use [Motorcontrol Desktop](https://github.com/tscircuit/motorcontrol/tree/main/desktop) for the NEMA17 updater.
- **Distance sensor, and the contact switches on macOS.** These use WebUSB, so they work as on the website: in Chrome or Edge, through the browser's own picker.
- **Installers.** There is no signed `.app` or `.exe` yet; the app starts from the command line.

## CLI

```text
tscircuit-devices list                       Show attached devices
tscircuit-devices watch                      Print devices as they come and go
tscircuit-devices motor status
tscircuit-devices motor move <steps> [--speed 40] [--resolution full] [--hold]
tscircuit-devices motor stop | beep | name <new name>
tscircuit-devices bldc status | stop | run <percent> <ms> [--reverse] | voltage <5|9|15|20>
tscircuit-devices buzzer beep [ms] | tone <hz> <ms> | stop
tscircuit-devices resetter status | on | off | cycle [seconds]
tscircuit-devices encoder | potentiometer    Print readings until Ctrl+C
tscircuit-devices send <kind> <command>      Send a console command to a module
```

`--json` gives machine-readable output, `--device <id>` chooses between several devices of one kind, and a failed move exits non-zero. From a checkout, run commands as `node src/cli/main.ts list`.

A port has one owner. While the desktop app has a device open on a page, the CLI and your own programs cannot open it, and the reverse.

## Library

```ts
import { connect, listDevices } from "@tscircuit/devices"

console.log(await listDevices())

const motor = await connect("stepper")          // waits for one to be plugged in
const result = await motor.move({ steps: 200, speed: 100 })
console.log(result.completed, result.position)
await motor.close()

const buzzer = await connect("buzzer")
await buzzer.tone(440, 300)

const dial = await connect("encoder")
dial.onChange(({ detents, pressed }) => console.log(detents, pressed))
```

`connect` takes a kind (`stepper`, `bldc`, `buzzer`, `resetter`, `encoder`, `potentiometer`), a device ID from `listDevices`, or a predicate. Use a `DeviceManager` for more control: `scan()`, `watch(listener)` for plug and unplug, and `open(device)`.

Motion needs a steady heartbeat from the host. The motor clients send it for you while a move or jog is running, and the controller stops the motor if your program exits or hangs.

Test without hardware by swapping the backend:

```ts
import { DeviceManager } from "@tscircuit/devices"
import { SimBackend, SimStepper } from "@tscircuit/devices/sim"

const manager = new DeviceManager({ backend: new SimBackend([new SimStepper()]) })
const motor = await manager.connect("stepper")
```

## Development

```sh
bun test            # library, device clients and the desktop server, all against simulated devices
bun run typecheck
bun run build       # compiles to dist/ for publishing
```

| Path | Contents |
| --- | --- |
| `src/lib` | Transport, device identification, `DeviceManager`, and one client per device |
| `src/lib/sim` | Simulated devices that speak the real protocols |
| `src/cli` | The `tscircuit-devices` command |
| `src/desktop` | Loopback server that hosts the sites and carries serial traffic |
| `ui` | Scripts added to the hosted pages: the `navigator.serial` replacement and per-site auto-connect |

The sites themselves are not copied here. The devices site is this repository's `web/`; `web/app.js` checks `navigator.serial.tscircuitDesktop` to give every recognised board a card. The motor dashboards come from a pinned commit of tscircuit/motorcontrol, set in `scripts/sync-sites.ts`; pass `--motorcontrol <path to dist>` to use a local checkout.
