import {drawTestPattern} from "./pattern.js"

export function displayControls(root, frames) {
  const el = id => root.getElementById(id)
  const canvas = el("screen")
  const ctx = canvas.getContext("2d", {willReadFrequently: true})
  let active

  function draw(source, width, height) {
    canvas.width = width
    canvas.height = height
    ctx.fillStyle = "black"
    ctx.fillRect(0, 0, width, height)
    if (source) {
      const w = source.videoWidth || source.width
      const h = source.videoHeight || source.height
      const scale = Math.min(width / w, height / h)
      ctx.drawImage(source, (width - w * scale) / 2, (height - h * scale) / 2, w * scale, h * scale)
    } else {
      drawTestPattern(ctx)
    }
    const rgba = ctx.getImageData(0, 0, width, height).data
    const bytes = new Uint8Array(width * height * 2)
    for (let i = 0, j = 0; i < rgba.length; i += 4) {
      bytes[j++] = (rgba[i] & 0xf8) | (rgba[i + 1] >> 5)
      bytes[j++] = ((rgba[i + 1] & 0x1c) << 3) | (rgba[i + 2] >> 3)
    }
    return bytes
  }

  // Decode only for the preview. The board receives the exact bytes it
  // acknowledged, without another canvas resize or color conversion.
  function preview(pixels) {
    const small = pixels.length === 19200
    canvas.width = small ? 120 : 480
    canvas.height = small ? 80 : 320
    const img = ctx.createImageData(canvas.width, canvas.height)
    for (let i = 0, j = 0; i < pixels.length; i += 2) {
      const color = (pixels[i] << 8) | pixels[i+1]
      img.data[j++] = (color >> 11) * 255 / 31
      img.data[j++] = ((color >> 5) & 63) * 255 / 63
      img.data[j++] = (color & 31) * 255 / 31
      img.data[j++] = 255
    }
    ctx.putImageData(img, 0, 0)
  }

  function reportBrightness(level) {
    if (!active || active.pending != null) return
    el("brightness").value = level
    el("brightness-value").textContent = level + "%"
  }

  function enableDisplay(exchange, busy, writeCommand, version) {
    if (active) return
    const player = active = {stopped: false}
    el("display").hidden = false
    const file = el("media-file")
    const pattern = el("pattern")
    const stop = el("video-stop")
    const [major, minor] = version.split(".").map(Number)
    const supportsBrightness = major > 1 || major === 1 && minor >= 1
    el("brightness-control").hidden = !supportsBrightness
    const slider = el("brightness")
    slider.oninput = () => {
      el("brightness-value").textContent = slider.value + "%"
      player.pending = slider.value
      if (!player.streaming) scheduleBrightness()
    }
    // Coalesce pointer events. During media playback send only between whole frames.
    function scheduleBrightness() {
      if (player.scheduled) return
      player.scheduled = true
      requestAnimationFrame(() => {
        player.scheduled = false
        if (active === player && !player.streaming) flushBrightness()
      })
    }
    function flushBrightness() {
      if (player.pending == null) return
      const value = player.pending
      player.pending = null
      return writeCommand("brightness " + value)
    }
    if (supportsBrightness) writeCommand("brightness")
    file.value = ""
    const restore = el("restore-frame")
    function lock(locked) {
      file.disabled = pattern.disabled = restore.disabled = locked
      busy(locked)
    }
    function storageNote() {
      if (active !== player) return
      restore.checked = frames.enabled
      el("storage-note").textContent = !frames.persistent ? "Browser storage unavailable. Changes apply only in this tab."
        : !frames.enabled ? "Off. No image is saved."
        : frames.pixels ? "Last image saved in this browser. Uncheck to forget it."
        : "This browser will save one image for this display."
    }
    restore.onchange = async () => {
      await frames.setEnabled(restore.checked)
      storageNote()
    }
    // Keep only the last acknowledged video frame, and avoid writing to
    // browser storage on every video frame.
    function saveVideoFrame() {
      if (!player.lastVideo) return
      const last = player.lastVideo
      player.lastVideo = null
      return frames.save(last)
    }
    window.addEventListener("pagehide", saveVideoFrame)
    player.cleanup = () => {
      window.removeEventListener("pagehide", saveVideoFrame)
      saveVideoFrame()
    }
    lock(true)
    stop.disabled = true
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    el("media-state").textContent = "Checking for a saved image…"
    frames.ready.then(() => {
      if (active !== player) return
      storageNote()
      lock(false)
      if (frames.enabled && frames.pixels) play(null, frames.pixels)
      else el("media-state").textContent = "Choose an image or video, or send the test pattern."
    })
    async function play(media, saved) {
      if (active !== player || file.disabled) return
      player.streaming = true
      lock(true)
      player.stopped = false
      let video, bitmap, url
      try {
        el("media-state").textContent = saved ? "Restoring last image…" : "Preparing display…"
        if (saved) preview(saved)
        if (media?.type.startsWith("video/")) {
          video = document.createElement("video")
          video.muted = true
          video.playsInline = true
          url = URL.createObjectURL(media)
          video.src = url
          await video.play()
          video.pause()
          video.currentTime = 0
        } else if (media) bitmap = await createImageBitmap(media)
        if (active !== player) return
        if (!player.initialized) {
          await exchange("init", "OK init")
          if (active !== player) return
          player.initialized = true
        }
        stop.disabled = !video
        let count = 0
        if (video) await video.play()
        do {
          if (active !== player || player.stopped) break
          const pixels = saved || draw(video || bitmap, video ? 120 : 480, video ? 80 : 320)
          if (!saved) el("media-state").textContent = video ? "Playing · frame " + (count + 1) : "Sending image…"
          await exchange(pixels.length === 19200 ? "video" : "image", "READY")
          if (active !== player) return
          await exchange(pixels, "OK frame")
          if (active !== player) return
          if (video) player.lastVideo = pixels
          else if (!saved) await frames.save(pixels)
          if (active !== player) return
          await flushBrightness()
          count++
        } while (video && !video.ended)
        if (active === player) el("media-state").textContent = saved ? "Last image restored." : video ? count + " video frames sent." : "Image sent to display."
      } catch (err) {
        if (active === player) el("media-state").textContent = err.message
      } finally {
        if (video) { video.pause(); video.removeAttribute("src"); video.load() }
        if (url) URL.revokeObjectURL(url)
        bitmap?.close()
        if (active === player) {
          await saveVideoFrame()
          if (active !== player) return
          storageNote()
          stop.disabled = true
          player.streaming = false
          scheduleBrightness()
          lock(false)
        }
      }
    }
    file.onchange = () => { const media = file.files[0]; file.value = ""; if (media) play(media) }
    pattern.onclick = () => play(null)
    stop.onclick = () => { player.stopped = true; stop.disabled = true }
  }

  function hideDisplay() {
    active?.cleanup()
    active = undefined
    el("display").hidden = true
  }
  return {enableDisplay, hideDisplay, reportBrightness}
}
