// Added to every page by tscircuit Devices. USB access belongs to the native process: this
// replaces navigator.serial with ports it opens, and tells the page which devices are attached.
(() => {
  const site = document.currentScript.dataset.site;
  const family = site === "motorcontrol" ? "motor" : "module";
  const launch = new URLSearchParams(location.hash.slice(1)).get("desktop");
  if (launch) {
    sessionStorage.setItem("tscircuit-devices-key", launch);
    history.replaceState(null, "", location.pathname + location.search);
  }
  const token = sessionStorage.getItem("tscircuit-devices-key") || "";
  const headers = {"X-Tscircuit-Devices": token};
  const serial = new EventTarget();
  const ports = new Map();
  const watchers = [];
  let state = {devices: [], auto: true, slots: {}, sites: {}};
  let choosing = false, ready = false, note = () => {}, shown = () => {};

  async function call(operation, data = {}, keepalive = false) {
    const response = await fetch("/api/" + operation, {
      method: "POST", keepalive, headers: {...headers, "Content-Type": "application/json"}, body: JSON.stringify(data)
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw Error(body.error || "tscircuit Devices is not responding.");
    return body.result;
  }

  const describe = d => d.kind ? [d.label, d.board, d.id || d.version].filter(Boolean).join(" · ") : d.label + " · " + d.path;
  const matches = (d, filters) => !filters?.length || filters.some(f =>
    (f.usbVendorId === undefined || f.usbVendorId === d.vendorId) && (f.usbProductId === undefined || f.usbProductId === d.productId));

  // One candidate needs no dialog. Anything else is the user's choice.
  async function choose(accept, preferred) {
    await refresh();
    const usable = state.devices.filter(d => !d.busy && accept(d));
    if (!usable.length) throw Error(state.devices.length
      ? "Every matching USB device is in use or belongs on another page."
      : "No USB serial devices found. Check the data cable and try again.");
    if (usable.length === 1) return usable[0];
    const dialog = document.createElement("dialog");
    dialog.className = "tscircuit-chooser";
    dialog.innerHTML = '<form method="dialog"><h2>Choose a USB device</h2><label>Device <select></select></label><p><button value="cancel">Cancel</button> <button value="ok">Select</button></p></form>';
    const select = dialog.querySelector("select");
    for (const device of usable) select.add(new Option(describe(device), device.path, false, device.key === preferred));
    document.body.append(dialog);
    const closed = new Promise(resolve => dialog.addEventListener("close", resolve, {once: true}));
    choosing = true;
    try {
      dialog.showModal();
      await closed;
    } finally {
      choosing = false;
      dialog.remove();
    }
    if (dialog.returnValue !== "ok") throw new DOMException("No device selected.", "NotFoundError");
    return usable.find(d => d.path === select.value);
  }

  class NativePort {
    constructor(device) { this.device = device; this.readable = this.writable = null; }
    getInfo() {
      // deviceKey and kind are additions: a stable name for this board, and what it was identified as.
      const {vendorId, productId, key, kind} = this.device;
      return {usbVendorId: vendorId, usbProductId: productId, deviceKey: key, kind};
    }
    async open({baudRate}) {
      if (this.key) throw new DOMException("The port is already open.", "InvalidStateError");
      const key = this.key = await call("open", {path: this.device.path, baudRate});
      this.onopen?.();
      const lost = () => {
        if (this.key !== key) return;
        this.key = null;
        this.onclose?.();
        announce("disconnect", this);
      };
      const stream = () => {
        let abort, reader;
        return new ReadableStream({
          pull: async controller => {
            try {
              if (!reader) {
                abort = new AbortController();
                const response = await fetch("/api/read?key=" + encodeURIComponent(key), {headers, signal: abort.signal});
                if (!response.ok) throw Error("Device disconnected.");
                reader = response.body.getReader();
              }
              const {value, done} = await reader.read();
              if (done) throw Error("Device disconnected.");
              controller.enqueue(value);
            } catch (error) {
              if (abort?.signal.aborted) return;
              controller.error(error);
              lost();
            }
          },
          // Web Serial lets a page read again after cancelling, so hand out a fresh stream.
          cancel: () => { abort?.abort(); if (this.key === key) this.readable = stream(); }
        }, {highWaterMark: 0});
      };
      this.readable = stream();
      this.writable = new WritableStream({
        write: async bytes => {
          const response = await fetch("/api/write?key=" + encodeURIComponent(key), {
            method: "POST", headers: {...headers, "Content-Type": "application/octet-stream"}, body: bytes
          });
          if (!response.ok) throw Error("Device disconnected.");
        }
      });
    }
    async setSignals(signals) { await call("signals", {key: this.key, set: signals}); }
    getSignals() { return call("signals", {key: this.key}); }
    async close() {
      const key = this.key;
      if (!key) return;
      this.key = this.readable = this.writable = null;
      this.onclose?.();
      await call("close", {key});
    }
  }

  // Web Serial fires these on the port, so pages read event.target.
  function announce(type, port) {
    const event = new Event(type);
    Object.defineProperty(event, "target", {value: port});
    event.port = port;
    serial.dispatchEvent(event);
  }

  const portFor = device => {
    let port = ports.get(device.path);
    if (!port || port.device.key !== device.key) ports.set(device.path, port = new NativePort(device));
    port.device = device;
    return port;
  };

  // A recognised device of this site's family counts as already granted, as if the user had
  // picked it in the browser's own chooser on an earlier visit.
  const granted = () => state.auto ? state.devices.filter(d => d.family === family && (!d.busy || ports.get(d.path)?.key)) : [];

  async function refresh() {
    const before = new Set(granted().map(d => d.path));
    state = await call("devices");
    shown();
    const now = granted();
    for (const [path, port] of ports) {
      if (state.devices.some(d => d.path === path)) continue;
      ports.delete(path);
      if (port.key) { port.key = null; port.onclose?.(); }
      announce("disconnect", port);
    }
    if (ready) for (const device of now) if (!before.has(device.path)) announce("connect", portFor(device));
    for (const watch of watchers) watch(state);
    return state;
  }
  const first = refresh().catch(() => {}).finally(() => { ready = true; });

  serial.tscircuitDesktop = true;
  serial.getPorts = async () => {
    await first;
    return granted().map(portFor);
  };
  serial.requestPort = async ({filters} = {}) => portFor(await choose(bridge.accept ?? (d => matches(d, filters)), bridge.preferred?.()));
  Object.defineProperty(navigator, "serial", {value: serial, configurable: true});

  addEventListener("pagehide", () => {
    for (const port of ports.values()) if (port.key) void call("close", {key: port.key}, true).catch(() => {});
  });
  const poll = () => { if (document.visibilityState === "visible") void refresh().catch(error => note(error.message)); };
  setInterval(poll, 1000);
  document.addEventListener("visibilitychange", poll);
  setInterval(() => void call("ping").catch(() => {}), 30000);

  const bridge = window.tscircuitDevices = {
    site, call, choose, describe, refresh, portFor,
    get state() { return state; },
    get choosing() { return choosing; },
    /** Called after every device poll with the latest state. */
    watch(listener) { watchers.push(listener); },
    /** Status line in the footer. */
    note(text) { note(text); },
    /** Address on the other site, carrying this tab's access. */
    link(target, path = "/") { return state.sites[target] ? state.sites[target] + path + "#desktop=" + encodeURIComponent(token) : null; },
  };

  addEventListener("DOMContentLoaded", () => {
    const css = document.createElement("link");
    css.rel = "stylesheet";
    css.href = "/_desktop/desktop.css";
    document.head.append(css);
    const bar = document.createElement("footer");
    bar.className = "tscircuit-desktop";
    bar.innerHTML = '<strong>tscircuit Devices</strong> <label><input type="checkbox" checked> Connect automatically</label> <span class="tscircuit-status" role="status" aria-live="polite"></span> <a class="tscircuit-other" hidden></a> <button type="button">Quit</button>';
    const auto = bar.querySelector("input"), status = bar.querySelector(".tscircuit-status"), other = bar.querySelector("a");
    note = text => { if (status.textContent !== text) status.textContent = text; };
    let synced = false;
    shown = () => {
      if (!synced) auto.checked = state.auto;
      synced = true;
      const target = site === "motorcontrol" ? "devices" : "motorcontrol";
      other.hidden = !state.sites[target];
      other.textContent = site === "motorcontrol" ? "All devices" : "Motor dashboards";
      if (state.sites[target]) other.href = bridge.link(target);
    };
    shown();
    auto.onchange = async () => {
      try { state.auto = await call("auto", {enabled: auto.checked}); }
      catch (error) { note(error.message); }
      auto.checked = state.auto;
      poll();
    };
    bar.querySelector("button").onclick = async () => {
      try {
        await call("quit");
        bar.textContent = "tscircuit Devices has quit. You can close this tab.";
      } catch (error) { alert(error.message); }
    };
    document.body.append(bar);
  });
})();
