import { raiseDtr } from "../transport.ts"
import type { SerialLink } from "../transport.ts"
import { MotorLink } from "./motor.ts"

/** Protocol 3 telemetry. See docs/protocol.md in tscircuit/motorcontrol for every field. */
export interface StepperTelemetry {
  type: "telemetry"
  compact?: boolean
  protocol: number
  device_id: string
  device_name?: string
  board_id?: string
  firmware_version?: string
  temperature_c: number | null
  motor_enabled: boolean
  motor_holding?: boolean
  motion_mode: "stopped" | "steps" | "continuous" | "braking" | "prepared" | string
  step_resolution: string
  speed_sps: number
  profile_speed_sps: number
  steps_executed: number
  steps_remaining: number | null
  stop_reason: string
  position_full_steps: number
  current_a: number | null
  alarm_active: boolean
  capabilities?: {
    resolutions: Record<string, number>
    full_steps_per_revolution: number
    min_speed_sps: number
    max_speed_sps: number | null
    max_steps: number
    jog_update_supported?: boolean
    hold_position_supported?: boolean
    pd_voltages?: number[]
    led_colors?: string[]
    [field: string]: unknown
  }
  [field: string]: unknown
}

export interface MoveOptions {
  /** Count in the selected resolution. Negative moves the other way. */
  steps: number
  /** Selected increments per second. */
  speed?: number
  resolution?: string
  /** Increments per second squared. The controller's default applies when omitted. */
  acceleration?: number
  /** Keep the coils energised at the target, where the firmware supports it. */
  hold?: boolean
  /** Resolve as soon as the controller accepts the move instead of when it finishes. */
  wait?: boolean
}

export interface JogOptions {
  direction: 1 | -1
  speed?: number
  resolution?: string
  acceleration?: number
}

export interface MoveResult {
  completed: boolean
  reason: string
  position: number
  telemetry: StepperTelemetry
}

/** A tscircuit stepper motor controller (NEMA8 to NEMA23 boards running motorcontrol firmware). */
export class StepperController extends MotorLink<StepperTelemetry> {
  static readonly kind = "stepper"
  readonly kind = "stepper"

  /** Takes an open link, waits for the first full status and returns a ready controller. */
  static async attach(link: SerialLink): Promise<StepperController> {
    const controller = new StepperController(link)
    try {
      await raiseDtr(link)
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

  get moving(): boolean {
    const mode = this.telemetry?.motion_mode
    return mode !== undefined && mode !== "stopped" && mode !== "prepared"
  }

  /** Requests and returns a fresh full telemetry snapshot. */
  async status(): Promise<StepperTelemetry> {
    const frame = this.nextTelemetry((t) => !t.compact, 2500)
    frame.catch(() => {})
    await this.send("status")
    return frame
  }

  /**
   * Runs a finite move and, unless `wait` is false, resolves when the motor has stopped. Check
   * `completed`: a stall, a fault or a stop from elsewhere ends the move early.
   */
  async move({ steps, speed = 40, resolution = "full", acceleration, hold, wait = true }: MoveOptions): Promise<MoveResult> {
    if (!Number.isInteger(steps) || steps === 0) throw Error("steps must be a non-zero whole number.")
    this.startHeartbeat()
    try {
      await this.send("start", {
        mode: "steps",
        resolution,
        direction: steps > 0 ? 1 : -1,
        speed_sps: speed,
        steps: Math.abs(steps),
        ...(acceleration === undefined ? {} : { acceleration_sps2: acceleration }),
        ...(hold ? { hold_position: true } : {}),
      })
    } catch (error) {
      this.stopHeartbeat()
      throw error
    }
    if (!wait) return this.result(this.telemetry!)
    // Any frame after the acknowledgement was produced after the move began.
    const expected = (Math.abs(steps) / speed) * 1000
    try {
      return this.result(await this.nextTelemetry((t) => t.motion_mode === "stopped", expected * 3 + 15000))
    } finally {
      if (!hold) this.stopHeartbeat()
    }
  }

  private result(telemetry: StepperTelemetry): MoveResult {
    return {
      completed: telemetry.stop_reason === "Step move complete",
      reason: telemetry.stop_reason,
      position: telemetry.position_full_steps,
      telemetry,
    }
  }

  /** Starts or retargets continuous motion. Call `release` to ramp down, or `stop` to cut power. */
  async jog({ direction, speed = 40, resolution = "full", acceleration }: JogOptions): Promise<void> {
    this.startHeartbeat()
    const fields = {
      resolution,
      direction,
      speed_sps: speed,
      ...(acceleration === undefined ? {} : { acceleration_sps2: acceleration }),
    }
    if (this.telemetry?.capabilities?.jog_update_supported) await this.send("jog", fields)
    else await this.send("start", { mode: "continuous", ...fields })
  }

  /** Ends a jog with a deceleration ramp and resolves once the motor has stopped. */
  async release({ hold = false } = {}): Promise<MoveResult> {
    await this.send("decelerate", hold ? { hold_position: true } : {})
    try {
      return this.result(await this.nextTelemetry((t) => t.motion_mode === "stopped", 15000))
    } finally {
      if (!hold) this.stopHeartbeat()
    }
  }

  /** Releases the coils immediately. */
  async stop(): Promise<void> {
    this.stopHeartbeat()
    await this.send("stop")
  }

  async beep(durationMs?: number): Promise<void> {
    await this.send("beep", durationMs === undefined ? {} : { duration_ms: durationMs })
  }

  /** Persists a new USB name. The controller restarts and re-enumerates afterwards. */
  async setName(name: string): Promise<void> {
    await this.send("set_device_name", { name })
  }

  async setAlarmThreshold(celsius: number): Promise<void> {
    await this.send("set_threshold", { threshold_c: celsius })
  }

  async setLed(color: string): Promise<void> {
    await this.send("set_led", { color })
  }

  /** Requests a USB-PD motor voltage. Motion is refused until the rail has settled. */
  async setMotorVoltage(voltage: number): Promise<void> {
    await this.send("set_pd_voltage", { voltage })
  }

  override async close(): Promise<void> {
    if (this.moving) await this.send("stop").catch(() => {})
    await super.close()
  }
}
