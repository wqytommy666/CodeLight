'use strict';

const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { ScanRound, matchLamp, freePort } = require('../shared/lamps');

class Discovery {
  constructor(devices, learn) {
    this.devices = devices;
    this.learn = learn;
  }
  stop() {
    const run = this.run;
    this.run = null;
    if (run?.running) run.child.kill();
  }
  start(executable) {
    this.stop();
    const child = spawn(executable, ['--scan'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const run = this.run = { child, round: new ScanRound(), running: true, error: '', started: Date.now() };
    let detail = '';
    child.stderr.on('data', data => { detail += data; });
    child.once('error', error => { run.error = error.message; run.running = false; });
    child.once('close', code => {
      run.running = false;
      if (code !== 0 && !run.error) run.error = detail.trim() || '蓝牙扫描中断，请重试';
    });
    readline.createInterface({ input: child.stdout }).on('line', line => {
      if (this.run !== run) return;
      try {
        const raw = JSON.parse(line);
        run.round.observe(raw);
        // An exact UUID match can enrich an existing record, never create one.
        const row = run.round.rows.get(raw.id);
        if (row?.hardwareId && !row.conflict) {
          const known = matchLamp(this.devices(), row);
          if (known?.id === row.id && !known.hardwareId) this.learn(known, row.hardwareId);
        }
      } catch (error) { run.error = error.message; }
    });
    return this.snapshot();
  }
  snapshot() {
    const run = this.run;
    if (!run) return { running: false, devices: [] };
    return { running: run.running, error: run.error, started: run.started, devices: run.round.list(this.devices()) };
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class MacPairing {
  constructor({ devices, workers, sync, command, confirm, save, delay = sleep }) {
    Object.assign(this, { devices, workers, sync, command, confirm, save, delay });
  }
  async check(ticket) {
    if (this.active !== ticket) throw new Error('已取消识别');
    const status = await this.command('status', 800, ticket.port);
    if (this.active !== ticket) throw new Error('已取消识别');
    if (!status.includes('device_id=' + ticket.id + ' ')) throw new Error('灯控端口对应的设备已变化');
    return status;
  }
  cancel() {
    this.active = null;
    this.sync();
  }
  async identify(candidate, bind) {
    if (this.active) throw new Error('请先完成当前灯的识别');
    if (!candidate || candidate.conflict || candidate.connectable === false) throw new Error('设备不可用，请重新搜索并核对编号');
    const known = matchLamp(this.devices(), candidate);
    const existing = known?.id === candidate.id && known.enabled;
    if (!bind && !existing) throw new Error('请先连接该设备');
    const used = new Set([...this.devices().map(d => d.port), ...this.workers.ports()]);
    const ticket = this.active = {
      ...candidate, port: existing ? known.port : freePort(used), preview: !existing, previousId: known?.id,
    };
    try {
      this.sync();
      let ready = false;
      for (let i = 0; i < 140; i++) {
        if (this.active !== ticket) throw new Error('已取消识别');
        try { ready = (await this.check(ticket)).includes('ble=ready '); }
        catch (e) { if (!['ECONNREFUSED', 'ECONNRESET'].includes(e.code)) throw e; }
        if (ready) break;
        await this.delay(500);
      }
      if (!ready) throw new Error('等待重试后仍未建立灯控通道，请检查供电、距离和其他设备占用');
      for (;;) {
        if (!(await this.command('identify', 900, ticket.port)).startsWith('OK')) throw new Error('识别指令发送失败');
        let verified = false;
        for (let i = 0; i < 20; i++) {
          await this.delay(300);
          const status = await this.check(ticket);
          if (!status.includes('ble=ready ') || status.includes('identify=failed')) break;
          if (status.includes('identify=ok')) { verified = true; break; }
        }
        if (!verified) throw new Error('识别闪灯未完成，请重试');
        if (!bind || existing) return { identified: true };
        const answer = await this.confirm(ticket, known);
        if (this.active !== ticket || answer === 'cancel') return { cancelled: true };
        if (answer === 'repeat') continue;
        if (answer !== 'yes') return { cancelled: true };
        const status = await this.check(ticket);
        if (!status.includes('ble=ready ') || !status.includes('identify=ok')) throw new Error('连接已变化，请重新识别');
        if (!(await this.command('adopt', 900, ticket.port)).startsWith('OK')) throw new Error('设备没有确认连接');
        if (this.active !== ticket || matchLamp(this.devices(), ticket)?.id !== ticket.previousId) {
          throw new Error('设备记录已变化，请重新搜索');
        }
        return this.save(ticket);
      }
    } finally {
      if (this.active === ticket) this.cancel();
    }
  }
}

module.exports = { Discovery, MacPairing };
