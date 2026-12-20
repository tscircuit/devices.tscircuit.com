import { readFileSync } from "node:fs"
import { MountingSheet } from "./MountingSheet"

// seveibar/nema17-usb-stepper v0.6.3. Dimensions are the PCB outline extents.
// The optional AS5600 is unpopulated. C_MOTOR_BULK has no CAD body.
export const mount = {
  title: "NEMA17 USB stepper driver · CH32X035 + SS8812T",
  heightNote: "PCB v0.6.3 · Envelope view at left · Allow 7.7 mm above PCB for bulk capacitor (omitted)",
  usbPorts: [
    { ref: "DATA", x: -6, y: 22.11, edge: "top", role: "Host", labelOffset: [-38, 49] },
    { ref: "PWR", x: 7, y: 22.11, edge: "top", role: "Motor supply", labelOffset: [23, 49] },
  ],
  controls: [
    { ref: "J1", label: "J1 · PH 4", x: 20.56, y: -4.2, labelX: 45, labelY: -33 },
  ],
  width: 42.3, height: 42.32, thickness: 1.6, diameter: 3.3,
  holes: [[-15.5,-15.5],[-15.5,15.5],[15.5,-15.5],[15.5,15.5]],
} as const

const model = readFileSync(new URL("../static/img/devices/nema17-ch32/board.glb", import.meta.url))
export default () => <MountingSheet mount={mount} releaseGlbUrl={"data:model/gltf-binary;base64," + model.toString("base64")} />
