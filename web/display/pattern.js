// The console and the firmware artwork generator both draw this 480 × 320 frame.
export const bars = ["#fff", "#ff0", "#0ff", "#0f0", "#f0f", "#f00", "#00f", "#111"]
export const barHeight = 214
export const background = "#18212e"

export function drawTestPattern(ctx) {
  bars.forEach((color, i) => {
    ctx.fillStyle = color
    ctx.fillRect(i * 60, 0, 60, barHeight)
  })
  ctx.fillStyle = background
  ctx.fillRect(0, barHeight, 480, 320 - barHeight)
  ctx.fillStyle = "#fff"
  ctx.font = "bold 28px system-ui"
  ctx.fillText("tscircuit", 20, 250)
  ctx.font = "16px system-ui"
  ctx.fillText("Flex display  /  480 × 320", 22, 275)
  ctx.fillText("Go to devices.tscircuit.com to control this display!", 22, 301)
}
