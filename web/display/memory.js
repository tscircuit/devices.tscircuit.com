// One acknowledged RGB565 frame per card. No original files, names or video.
function transaction(mode, request) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("tscircuit.display", 1)
    open.onupgradeneeded = () => {
      if (!open.result.objectStoreNames.contains("frames")) {
        open.result.createObjectStore("frames")
      }
    }
    open.onerror = open.onblocked = () => reject(Error("Display storage unavailable"))
    open.onsuccess = () => {
      const db = open.result
      try {
        const tx = db.transaction("frames", mode)
        const result = request(tx.objectStore("frames"))
        tx.oncomplete = () => resolve(result.result)
        tx.onerror = tx.onabort = () => reject(tx.error || Error("Display storage unavailable"))
      } catch (error) { reject(error) }
      finally { db.close() }
    }
  })
}

export function displayMemory(id) {
  // Keep the in-memory copy across serial sessions, including when storage
  // is unavailable. Serialize writes so removing a card always wins.
  const memory = {enabled:true, pixels:null, persistent:true}
  let queue = memory.ready = transaction("readonly", store => store.get(id)).then(value => {
    if (value === false) memory.enabled = false
    if (value instanceof Uint8Array && [307200,19200].includes(value.length)) memory.pixels = value
  }).catch(() => { memory.persistent = false })

  function update(value) {
    memory.pixels = value || null
    queue = queue.then(() => transaction("readwrite", store =>
      value == null ? store.delete(id) : store.put(value, id)
    )).then(() => { memory.persistent = true }, () => { memory.persistent = false })
    return queue
  }
  memory.save = pixels => (memory.enabled ? update(pixels) : Promise.resolve())
  memory.setEnabled = enabled => {
    memory.enabled = enabled
    return update(enabled ? null : false)
  }
  memory.remove = () => update(null)
  return memory
}
