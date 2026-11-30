// Motor dashboards: connect each Connect button to its controller without being asked.
(() => {
  // Decide which controller each empty Connect button should take, and what to tell the user.
  // A dashboard with one button takes its last controller, or the only free one. A gantry takes
  // only controllers already assigned to an axis: a guessed axis would apply another axis's limits.
  function plan(slots, devices, saved, kind, cooling = new Set()) {
    const mine = devices.filter(d => d.kind === kind);
    const free = mine.filter(d => !d.busy);
    const empty = slots.filter(s => !s.connected);
    const taken = new Set();
    const picks = [];
    let waiting = false;
    const take = (slot, device) => {
      taken.add(device.key);
      if (cooling.has(device.key)) waiting = true;
      else picks.push({slot, device});
    };
    for (const slot of empty) {
      const device = free.find(d => d.key === saved[slot.key] && !slot.hold.has(d.key) && !taken.has(d.key));
      if (device) take(slot, device);
    }
    if (slots.length === 1 && empty.length && !taken.size) {
      const options = free.filter(d => !empty[0].hold.has(d.key));
      if (options.length === 1) take(empty[0], options[0]);
    }
    const spare = free.filter(d => !taken.has(d.key));
    let status = "";
    if (!empty.length) status = "";
    else if (picks.length) status = "Connecting…";
    else if (waiting) status = "Connection failed. Trying again…";
    else if (spare.some(d => empty.some(s => s.hold.has(d.key))))
      status = "Disconnected. Choose Connect, or unplug and replug DATA, to reconnect.";
    else if (spare.length && slots.length === 1) status = spare.length + " controllers found. Choose Connect to pick one.";
    else if (spare.length) status = "New controller found. Choose a Connect button to give it an axis. The choice is remembered.";
    else if (mine.length && slots.length === 1) status = "The controller is in use in another tscircuit Devices tab.";
    else if (mine.length) status = "Waiting for another controller. Plug its DATA port into this computer.";
    else if (devices.some(d => d.family === "motor")) status = kind === "bldc"
      ? "A stepper controller is connected. Open a stepper dashboard to use it."
      : "A BLDC controller is connected. Open Single BLDC to use it.";
    else status = "Waiting for a controller. Plug its DATA port into this computer.";
    return {picks, status};
  }
  if (typeof module !== "undefined") { module.exports = {plan}; return; }

  const bridge = window.tscircuitDevices;
  const page = location.pathname.split("/").pop().replace(/\.html$/, "") || "index";
  const kind = page === "bldc" ? "bldc" : "stepper";
  const slots = [];
  const cooling = new Map();
  let asking = null, clicking = false;

  // A dashboard only ever wants its own kind of controller. Unrecognised ports stay selectable.
  bridge.accept = d => !d.kind || d.kind === kind;
  bridge.preferred = () => asking && bridge.state.slots[asking.key];

  const serial = navigator.serial, pick = serial.requestPort;
  serial.requestPort = async options => {
    const slot = asking;
    asking = null;
    const offer = slot?.offer;
    if (slot) slot.offer = null;
    try {
      const port = offer ? bridge.portFor(offer) : await pick(options);
      if (!slot) return port;
      slot.pending = Date.now() + 5000;
      port.onopen = () => {
        slot.port = port;
        slot.since = Date.now();
        slot.pending = 0;
        const {key, kind: found} = port.device;
        if (found && bridge.state.slots[slot.key] !== key)
          bridge.call("remember", {slot: slot.key, device: key}).then(saved => { bridge.state.slots = saved; }).catch(() => {});
      };
      port.onclose = () => { if (slot.port === port) slot.port = null; };
      return port;
    } catch (error) {
      if (slot) slot.pending = 0;
      throw error;
    }
  };

  const label = slot => slot.button.textContent.trim();
  const connected = slot => !!slot.port || /^disconnect/i.test(label(slot));

  // The dashboard's own Connect handler does the connecting, so both paths stay identical.
  function tick(state) {
    if (!slots.length) return;
    const now = Date.now();
    const present = new Set(state.devices.map(d => d.key));
    for (const key of cooling.keys()) if (!present.has(key)) cooling.delete(key);
    for (const slot of slots) {
      for (const key of slot.hold) if (!present.has(key)) slot.hold.delete(key);
      if (slot.port && now - slot.since > 5000) cooling.delete(slot.port.device.key);
      slot.connected = connected(slot);
    }
    if (!state.auto) return bridge.note("Automatic connection is off. Choose Connect to select a controller.");
    const blocked = new Set([...cooling].filter(([, c]) => c.until > now).map(([key]) => key));
    const {picks, status} = plan(slots, state.devices, state.slots, kind, blocked);
    bridge.note(status);
    // One at a time: each dashboard asks for its port a moment after the click.
    const next = picks.find(p => !p.slot.button.disabled && /^connect/i.test(label(p.slot)));
    if (!next || bridge.choosing || slots.some(s => s.pending > now)) return;
    const tries = (cooling.get(next.device.key)?.tries || 0) + 1;
    cooling.set(next.device.key, {tries, until: now + Math.min(30000, 1000 * 2 ** tries)});
    next.slot.offer = next.device;
    clicking = true;
    try { next.slot.button.click(); } finally { clicking = false; }
  }

  addEventListener("DOMContentLoaded", () => {
    for (const id of ["connect", "connectX", "connectY", "connectZ"]) {
      const button = document.getElementById(id);
      const axis = id.slice(7);
      // Both gantry dashboards drive the same machine, so they share axis assignments.
      if (button) slots.push({button, key: (axis && !document.body.dataset.singleMotor ? "gantry" : page) + ":" + axis,
        hold: new Set(), connected: false, port: null, pending: 0, offer: null, since: 0});
    }
    document.addEventListener("click", event => {
      const slot = slots.find(s => s.button === event.target.closest?.("button"));
      if (!slot) return;
      if (connected(slot)) {
        // Disconnecting by hand stays disconnected until asked, or until the cable is replugged.
        if (!clicking) slot.hold = new Set(bridge.state.devices.map(d => d.key));
        return;
      }
      if (!clicking) slot.hold.clear();
      asking = slot;
      slot.pending = Date.now() + 5000;
    }, true);
    bridge.watch(tick);
    tick(bridge.state);
  });
})();
