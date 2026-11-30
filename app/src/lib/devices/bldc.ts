import { raiseDtr } from "../transport.ts"
import type { SerialLink } from "../transport.ts"
import { MotorLink } from "./motor.ts"

/** bldc-1 telemetry. See firmware-c/bldc/README.md in tscircuit/motorcontrol. */
export interface BldcTelemetry {
  type: "telemetry"
  compact?: boolean
  protocol: "bldc-1"
  device_id: string
  firmware_version: string
  state: "power_off" | "power_not_ready" | "idle" | "settling" | "armed" | "starting" | "running" | "fault" | string
  reason: string
  armed: boolean
  motor_enabled: boolean
  power_ready: boolean
  pd_voltage_requested: number
  vbus_v: number
  vmotor_v: number
  feed_current_a: number
  electrical_hz: number
  command_percent: number
  direction: number
  remaining_ms: number
  last_stop_reason: string
  [field: string]: unknown
}

export interface RunOptions {
  /** 0 to 100 percent of the driver's voltage reference. */
  percent: number
  /** 100 to 60000 ms, or 0 to run until `stop`. */
  durationMs: number
  direction?: 1 | -1
}

/** The tscircuit single BLDC controller (RP2040 / MCT8329A). */
export class BldcController extends MotorLink<BldcTelemetry> {
  static readonly kind = "bldc"
  readonly kind = "bldc"

  /**
   * Opens a control session. This stops and disarms the motor, as the dashboard does on connect,
   * and starts the heartbeat the controller requires for arming.
   */
  static async attach(link: SerialLink): Promise<BldcController> {
    const controller = new BldcController(link)
    try {
      await raiseDtr(link)
      await controller.send("hello")
      controller.startHeartbeat()
      await controller.status()
      return controller
    } catch (error) {
      await controller.close()
      throw error
    }
  }

  get id(): string | undefined {
    return this.telemetry?.device_id
  }

  async status(): Promise<BldcTelemetry> {
    const frame = this.nextTelemetry(() => true, 2500)
    frame.catch(() => {})
    await this.send("status")
    return frame
  }

  /** Verifies the drive profile at the selected voltage. Arming lapses after 30 seconds. */
  async arm(): Promise<void> {
    await this.send("arm", {}, 5000)
  }

  /** Starts a run. Requires a fresh `arm`. Resolves when the controller accepts the command. */
  async start({ percent, durationMs, direction = 1 }: RunOptions): Promise<void> {
    await this.send("start", { percent, duration_ms: durationMs, direction })
  }

  /** Arms, runs for `durationMs` and resolves when the motor has stopped. */
  async run(options: RunOptions): Promise<BldcTelemetry> {
    if (!options.durationMs) throw Error("run needs a duration. Use arm and start for an open-ended run.")
    await this.arm()
    await this.start(options)
    return this.nextTelemetry((t) => !t.motor_enabled && !t.armed, options.durationMs + 10000)
  }

  /** Changes the reference while running, without extending the deadline. */
  async setSpeed(percent: number): Promise<void> {
    await this.send("set_speed", { percent })
  }

  /** Stops and disarms. */
  async stop(): Promise<void> {
    await this.send("stop")
  }

  /** Requests a 5, 9, 15 or 20 V USB-PD contract. The controller disarms first. */
  async setMotorVoltage(voltage: 5 | 9 | 15 | 20): Promise<void> {
    await this.send("set_pd_voltage", { voltage }, 8000)
  }

  override async close(): Promise<void> {
    if (this.telemetry?.motor_enabled || this.telemetry?.armed) await this.send("stop").catch(() => {})
    await super.close()
  }
}
