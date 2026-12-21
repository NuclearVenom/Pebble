const toolName = id => id === "pdf" ? "PDF" : id[0].toUpperCase() + id.slice(1);
const count = (n, noun) => n + " " + noun + (n === 1 ? "" : "s");
const downloadIcon = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5v9m-3.5-3.4L8 10.6l3.5-3.5M2 10v2.5A1.5 1.5 0 0 0 3.5 14h9a1.5 1.5 0 0 0 1.5-1.5V10"/></svg>';
const removeIcon = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4h12M6 4V2h4v2M3.5 4l.8 9a1 1 0 0 0 1 1h5.4a1 1 0 0 0 1-1l.8-9M6.5 7v4M9.5 7v4"/></svg>';

const descriptions = {
  archives: "Create, inspect and extract ZIP archives.",
  basics: "Organize files, edit text, validate JSON and check system details.",
  data: "Read CSV tables and convert them to JSON.",
  images: "Resize, compress, crop and convert images.",
  media: "Trim and compress videos, extract audio and save frames.",
  pdf: "Merge, split and rearrange PDFs, or extract pages and text.",
  utilities: "Convert measurements between units of length.",
};

// The manager reports packages, the smallest independently installable units.
// Keep the inventory separate from the restricted script catalog used by chat.
export function createToolManager({ document, get, invoke, listen, showTools, render }) {
  const groups = get("groups");
  const counts = get("counts");
  const expanded = new Set();
  const actions = new Map();
  let inventory;
  let loading = false;
  let transfer;

  const listening = Promise.resolve(listen("scovil-tool-progress", ({ payload }) => {
    if (!transfer?.install || payload.id !== transfer.id || !payload.total) return;
    transfer.percent = Math.floor(100 * payload.downloaded / payload.total);
    updateRing();
  })).catch(() => {});

  function updateRing() {
    const ring = actions.get(transfer.id);
    if (!ring) return;
    ring.style.setProperty("--progress", transfer.percent + "%");
    ring.setAttribute("aria-valuenow", String(transfer.percent));
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function row(id, local) {
    const item = element("div", "scovil-tool");
    const ops = inventory.packages[id];
    const name = toolName(id);
    const label = element("button", "scovil-disclosure");
    label.type = "button";
    label.value = id;
    const list = element("div", "scovil-operation-list", ops.join(", "));
    list.id = "scovil-ops-" + id;
    list.hidden = !expanded.has(id);
    label.setAttribute("aria-controls", list.id);
    label.setAttribute("aria-expanded", String(!list.hidden));
    const tip = element("span", "scovil-tip", descriptions[id] || name);
    tip.id = "scovil-tip-" + id;
    tip.setAttribute("role", "tooltip");
    label.setAttribute("aria-describedby", tip.id);
    label.setAttribute("aria-label", name + ", " + count(ops.length, "operation"));
    label.append(element("span", "scovil-tool-name", name), element("span", "scovil-operations", count(ops.length, "operation")), tip);
    const positionTip = () => {
      const space = label.getBoundingClientRect().top - get("tools").getBoundingClientRect().top;
      tip.classList.toggle("below", space < tip.offsetHeight + 8);
    };
    label.addEventListener("mouseenter", positionTip);
    label.addEventListener("focus", positionTip);
    label.addEventListener("click", () => {
      list.hidden = !list.hidden;
      label.setAttribute("aria-expanded", String(!list.hidden));
      if (list.hidden) expanded.delete(id);
      else {
        expanded.add(id);
        list.scrollIntoView?.({ block: "nearest" });
      }
    });
    item.appendChild(label);
    if (inventory.edition === "air") {
      const action = element("button", local ? "scovil-remove" : "scovil-download");
      action.type = "button";
      action.title = local ? "Remove " + name + " from device" : "Download " + name;
      action.setAttribute("aria-label", action.title);
      action.innerHTML = local ? removeIcon : downloadIcon;
      action.addEventListener("click", () => change(id, !local));
      item.appendChild(action);
      actions.set(id, action);
    }
    item.appendChild(list);
    return item;
  }

  function draw(moved) {
    const { packages, installed, storageBytes, edition } = inventory;
    const air = edition === "air";
    const ids = Object.keys(packages);
    const device = ids.filter(id => installed.includes(id));
    const available = ids.filter(id => !installed.includes(id));
    const operations = Object.values(packages).reduce((sum, ops) => sum + ops.length, 0);
    get("device-count").textContent = count(device.length, "tool") + " on device";
    get("cloud").hidden = !air;
    get("cloud-count").textContent = available.length + " in cloud";
    get("tools-title").textContent = "Scovil " + (air ? "Air" : "Core") + " tools";
    get("total").textContent = count(ids.length, "tool") + " · " + count(operations, "operation");
    get("storage").textContent = (storageBytes / 1_000_000).toFixed(2) + " MB used";
    const oldTop = actions.get(moved)?.parentNode.getBoundingClientRect?.().top;
    actions.clear();
    const children = [];
    function group(name, list, local) {
      const header = element("h3", "scovil-group", name);
      header.appendChild(element("span", "", list.length));
      children.push(header);
      if (!list.length) children.push(element("div", "scovil-empty", local ? "No tools stored on this device." : "All tools are on this device."));
      for (const id of list) {
        children.push(row(id, local));
      }
    }
    group("On device", device, true);
    if (air) group("Cloud", available, false);
    groups.replaceChildren(...children);
    const arrived = actions.get(moved)?.parentNode;
    if (arrived && oldTop != null) {
      const offset = oldTop - arrived.getBoundingClientRect().top;
      arrived.style.setProperty("--tool-travel", offset + "px");
      arrived.classList.add("arrived");
    }
  }

  async function refresh() {
    if (loading || transfer) return;
    loading = true;
    get("device-count").textContent = "Checking tools…";
    get("cloud").hidden = true;
    expanded.clear();
    render();
    let error = "";
    try {
      inventory = await invoke("scovil_inventory");
      draw();
    } catch (err) {
      inventory = null;
      get("device-count").textContent = "Retry loading tools";
      error = String(err?.message || err);
    } finally {
      loading = false;
      render(error);
    }
  }

  async function change(id, install) {
    if (transfer || loading) return;
    transfer = { id, install, percent: 0 };
    const ring = actions.get(id);
    ring.classList.add("transferring");
    ring.setAttribute("role", "progressbar");
    ring.setAttribute("aria-label", (install ? "Downloading " : "Removing ") + toolName(id));
    if (install) updateRing();
    for (const action of actions.values()) action.disabled = true;
    render();
    let error = "";
    try {
      await listening;
      inventory = await invoke("scovil_change_tool", { id, install });
    } catch (err) {
      error = String(err?.message || err);
    } finally {
      transfer = null;
      draw(error ? null : id);
      render(error);
    }
  }

  counts.addEventListener("click", () => inventory ? showTools() : refresh());
  return {
    get busy() { return loading || !!transfer; },
    get loading() { return loading; },
    refresh,
  };
}
