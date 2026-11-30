// Devices page: modules get their cards from the page itself, because the bridge reports every
// recognised module as an already granted port. Motor controllers have their own dashboards, so
// they are listed here with links to them.
(() => {
  const bridge = window.tscircuitDevices;
  const dashboards = {
    stepper: [["Motor bench", "/motor-bench.html"], ["Single motor", "/single-motor.html"], ["Gantry", "/gantry.html"], ["3 axis gantry", "/three-axis-gantry.html"]],
    bldc: [["Single BLDC", "/bldc.html"]],
  };
  let list, shown = "";

  function render(state) {
    const motors = state.devices.filter(d => d.family === "motor");
    const modules = state.devices.filter(d => d.family === "module");
    bridge.note(!state.auto ? "Automatic connection is off. Choose Add device to select a board."
      : motors.length || modules.length ? "" : "Waiting for a device. Plug in a USB data cable.");
    const signature = JSON.stringify([motors.map(d => [d.key, d.label, d.kind, d.board, d.busy]), state.sites.motorcontrol]);
    if (!list || signature === shown) return;
    shown = signature;
    list.replaceChildren(...motors.map(d => {
      const card = document.createElement("article");
      card.className = "tscircuit-motor";
      const title = document.createElement("h2");
      title.textContent = d.label;
      const detail = document.createElement("p");
      detail.textContent = [d.kind === "bldc" ? "BLDC controller" : "Stepper controller", d.board, d.id].filter(Boolean).join(" · ") +
        (d.busy ? " · in use in a dashboard" : "");
      const links = document.createElement("p");
      for (const [name, path] of state.sites.motorcontrol ? dashboards[d.kind] || [] : []) {
        const a = document.createElement("a");
        a.textContent = name;
        a.href = bridge.link("motorcontrol", path);
        links.append(a);
      }
      if (!state.sites.motorcontrol) links.textContent = "Motor dashboards are not installed.";
      card.append(title, detail, links);
      return card;
    }));
    list.hidden = !motors.length;
    // The page's own hint only knows about module cards.
    const empty = document.getElementById("empty");
    if (empty && motors.length) empty.hidden = true;
  }

  addEventListener("DOMContentLoaded", () => {
    list = document.createElement("div");
    list.id = "tscircuit-motors";
    list.hidden = true;
    document.getElementById("devices")?.after(list);
    bridge.watch(render);
    render(bridge.state);
  });
})();
