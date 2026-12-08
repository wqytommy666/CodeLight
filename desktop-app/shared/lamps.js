'use strict';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
function deviceId(value) {
  const id = String(value || '').trim();
  // Web Bluetooth IDs are opaque, case-sensitive strings.
  return uuid.test(id) ? id.toUpperCase() : id;
}

function address(value) {
  const hex = String(value || '').replace(/[:-]/g, '').toUpperCase();
  return /^[A-F0-9]{12}$/.test(hex) && !/^(0{12}|F{12})$/.test(hex) ? hex : '';
}

function advertisedAddress(data) {
  // Only trust the known JTX payload layout. Never match by name, RSSI or suffix.
  const match = /^FFFF([A-F0-9]{12})66FF030400$/.exec(String(data || '').replace(/\s/g, '').toUpperCase());
  return address(match?.[1]);
}

function matchLamp(devices, candidate) {
  const id = deviceId(candidate.id);
  const hw = address(candidate.hardwareId);
  const byId = devices.find(d => deviceId(d.id) === id);
  const byHardware = hw && devices.find(d => address(d.hardwareId) === hw);
  if (byId && ((byHardware && byHardware !== byId) || (hw && byId.hardwareId && hw !== byId.hardwareId))) {
    throw new Error('硬件编号与已有记录冲突，请核对实体灯后再试');
  }
  return byHardware || byId || null;
}

function freePort(used) {
  for (let port = 48733; port <= 48832; port++) if (!used.has(port)) return port;
  throw new Error('没有可用的灯控端口');
}

class ScanRound {
  constructor() { this.rows = new Map(); }
  observe(raw, now = Date.now()) {
    const id = deviceId(raw.id);
    if (!uuid.test(id)) return;
    const previous = this.rows.get(id);
    const hardwareId = advertisedAddress(raw.manufacturer) || previous?.hardwareId || '';
    const conflict = previous?.conflict || Boolean(previous?.hardwareId && previous.hardwareId !== hardwareId);
    const rssi = Number(raw.rssi);
    this.rows.set(id, { id, name: raw.name, hardwareId, conflict,
      rssi: rssi < 0 && rssi >= -127 ? rssi : previous?.rssi || null,
      connectable: raw.connectable !== false, lastSeen: now });
  }
  list(devices, now = Date.now()) {
    const unique = new Map();
    for (const row of this.rows.values()) {
      if (now - row.lastSeen > 60000) continue;
      const key = row.hardwareId || row.id;
      const old = unique.get(key);
      if (!old || row.lastSeen >= old.lastSeen) unique.set(key, row);
    }
    return [...unique.values()].map(row => {
      let known;
      try { known = matchLamp(devices, row); } catch { return { ...row, conflict: true }; }
      return { ...row, configuredId: known?.id, configuredName: known?.name, configuredEnabled: known?.enabled };
    });
  }
}

// Keep live children and their ports stable across unrelated changes. A retiring
// process owns its port until exit, including during a rapid release/reconnect.
class LampWorkers {
  constructor(launch) {
    this.launch = launch;
    this.live = new Map();
    this.retiring = new Set();
    this.wanted = new Map();
  }
  ports() { return [...this.live.values(), ...this.retiring].map(w => w.port); }
  stop(id) {
    const worker = this.live.get(id);
    if (!worker) return;
    this.live.delete(id);
    this.retiring.add(worker);
    worker.child.kill('SIGTERM');
  }
  sync(devices) {
    this.wanted = new Map(devices.map(d => [d.id, d]));
    for (const [id, w] of this.live) if (this.wanted.get(id)?.port !== w.port) this.stop(id);
    for (const d of devices) {
      if (this.live.has(d.id) || [...this.retiring].some(w => w.port === d.port || w.id === d.id)) continue;
      const child = this.launch(d);
      const worker = { id: d.id, port: d.port, child };
      this.live.set(d.id, worker);
      const exited = () => {
        if (!this.retiring.delete(worker) && this.live.get(d.id) !== worker) return;
        if (this.live.get(d.id) === worker) this.live.delete(d.id);
        setTimeout(() => this.sync([...this.wanted.values()]), 500).unref();
      };
      child.once('exit', exited);
      child.once('error', exited);
    }
  }
}

module.exports = { deviceId, address, advertisedAddress, matchLamp, freePort, ScanRound, LampWorkers };
