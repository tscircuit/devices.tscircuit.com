// The three CH340C contact boards report the same USB descriptors. A single
// actuation can suggest the mechanism, but only the user can confirm it.
export async function detectContact(read, names, checkSerial) {
  const dialog = document.getElementById("detect-contact")
  const prompt = document.getElementById("detect-prompt")
  const result = document.getElementById("detect-result")
  const confirm = document.getElementById("detect-confirm")
  const serial = document.getElementById("detect-serial")
  const retry = document.getElementById("detect-retry")
  let initial, candidate, stable, since, changedAt, suggestion, accepted
  function reset() {
    initial = candidate = stable = changedAt = suggestion = undefined
    prompt.textContent = "Leave the control at rest for a moment."
    result.textContent = ""
    confirm.hidden = retry.hidden = true
  }
  function suggest(kind, message) {
    suggestion = kind
    result.textContent = message
    confirm.textContent = "Add " + names[kind]
    confirm.hidden = retry.hidden = false
  }
  reset()
  confirm.onclick = () => { accepted = suggestion; dialog.close() }
  retry.onclick = reset
  serial.hidden = !checkSerial
  serial.onclick = () => {
    // Keep the user gesture for the separate Web Serial permission prompt.
    checkSerial()
    dialog.close()
  }
  dialog.showModal()
  try {
    while (dialog.open) {
      const value = await read()
      if (!dialog.open) break
      if (typeof value !== "boolean") throw Error("Switch signal unavailable")
      const now = performance.now()
      if (value !== candidate) {
        candidate = value
        since = now
      } else if (now - since >= 20 && value !== stable) {
        stable = value
        if (initial === undefined) {
          initial = stable
          prompt.textContent = "Flip the lever once or briefly press the control, then let go."
        } else if (stable !== initial) {
          changedAt = now
          prompt.textContent = "Let go and leave the control in place."
          suggestion = undefined
          confirm.hidden = true
          result.textContent = ""
        } else {
          // Normally closed limit switch vs normally open pushbutton.
          suggest(initial ? "limit" : "button", "The contact returned to its starting position.")
        }
      }
      if (!suggestion && stable !== initial && stable === candidate && now - changedAt >= 1200) {
        suggest("toggle", "The contact stayed in its new position.")
      }
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    if (!accepted) throw new DOMException("Detection canceled", "AbortError")
    return accepted
  } finally {
    dialog.close()
    confirm.onclick = serial.onclick = retry.onclick = null
  }
}
