// 工作台夹簿：权威本地状态，原子落盘。
// 设备按钮、回执延迟、设备重启（序号从 1 重新开始）都不能改变夹簿事实；
// 恢复时从夹簿重建未做工序、定位证明和谁能开工。

import { writeFile, rename, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const TICKET_STATUS = Object.freeze({
  PROMISED: 'promised',   // 已承诺，等待接班签收
  HANDED: 'handed',       // 接班人已签收实际工序
  CLOSED: 'closed',       // 该步骤已用合格证据结清
  REASSIGNED: 'reassigned',
  BLOCKED: 'blocked',     // 姿态对不回，需要重领试读
  DONE_OUT: 'done-out',   // 已交下一站
});

export class LedgerError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
    this.details = details;
  }
}

export function freshState(input) {
  return {
    schema: 1,
    stations: input.stations,
    heads: input.heads,
    parts: structuredClone(input.parts),
    resources: structuredClone(input.resources),
    devices: {},          // source -> { url, boot, after, commandsVerbs }
    planEvents: [],       // 从 case.json 吸收的计划与历史事实
    evidence: {},         // 证据 id -> 证据对象（身份是 source.device+key，与序号无关）
    tickets: {},          // `${step}-${part}` -> 工序牌
    commands: {},         // `${source}:${id}` -> 设备动作记录快照
    receipts: {},         // `${source}:${key}` -> 已吸收的现场回证（跨设备允许同名 key）
    keeper: {
      name: input.resources.keeper.name,
      capacity: input.resources.keeper.capacity,
      occupant: null,
      receivedAt: null,
      free: true,
      freeAt: 0,
      queue: [],
      history: [],
    },
    stationsState: {
      // S 的原台夹持：part 仍在夹着时 occupied，只有真实放松回证才能清空
      S: { occupied: false, part: null, untilReason: null },
    },
    facts: [],            // 追加式业务事实流
  };
}

export class Ledger {
  constructor(state, filePath = null) {
    this.state = state;
    this.filePath = filePath;
  }

  static async open(filePath, input) {
    let state;
    if (filePath) {
      try {
        state = JSON.parse(await readFile(filePath, 'utf8'));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        state = freshState(input);
      }
    } else {
      state = freshState(input);
    }
    return new Ledger(state, filePath);
  }

  async persist() {
    if (!this.filePath) return;
    const tmp = this.filePath + '.writing';
    await writeFile(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    await rename(tmp, this.filePath);
  }

  fact(entry) {
    const at = this.state.facts.length + 1;
    const row = { at, minute: entry.minute ?? null, ...entry };
    this.state.facts.push(row);
    return row;
  }

  // ---- 设备 ----------------------------------------------------------------

  registerDevice(source, info) {
    this.state.devices[source] = {
      url: info.url,
      boot: info.boot,
      after: info.after ?? 0,
      wire: info.wire,
      role: info.role,
    };
    return this.state.devices[source];
  }

  deviceBooted(source, boot) {
    const device = this.state.devices[source];
    if (!device) throw new LedgerError('unknown-device', `夹簿中没有设备 ${source}`);
    device.boot = boot;
    device.after = 0; // 新代序号从 1 开始，但业务身份不依赖序号
  }

  // ---- 证据 ----------------------------------------------------------------

  addEvidence(ev) {
    if (this.state.evidence[ev.id]) return this.state.evidence[ev.id]; // 按设备+回证键幂等
    this.state.evidence[ev.id] = ev;
    return ev;
  }

  hasReceipt(source, key) {
    return Object.hasOwn(this.state.receipts, `${source}:${key}`);
  }

  markReceipt(source, key, row) {
    const id = `${source}:${key}`;
    if (!Object.hasOwn(this.state.receipts, id)) {
      this.state.receipts[id] = { source, key, minute: row.minute, kind: row.kind };
    }
    return this.state.receipts[id];
  }

  evidenceOf(part) {
    return Object.values(this.state.evidence).filter(ev => ev.part === part);
  }

  // ---- 工序牌 --------------------------------------------------------------

  ensureTicket({ part, step, posture, allowedPostures, head, minute, origin }) {
    const id = `${step}-${part}`;
    const existing = this.state.tickets[id];
    if (existing) return existing;
    // 已经在用的工序牌按旧编号继续查：part/step/posture/head 保留旧承诺字段
    this.state.tickets[id] = {
      id, part, step,
      posture: posture ?? null,                 // 承诺时的姿态
      allowedPostures: allowedPostures ?? (posture ? [posture] : []),
      head: head ?? null,                       // 承诺时的接头代次
      status: TICKET_STATUS.PROMISED,
      origin: origin ?? 'dispatch',
      openedAt: minute,
      crew: null,
      boundEvidence: [],                        // 承诺绑定的旧证据（只支持本牌本步）
      closingEvidence: null,                    // 实际结清本步的证据
      credential: null,                         // 双点凭证（two 专用）
      note: null,
    };
    return this.state.tickets[id];
  }

  ticket(id) {
    const ticket = this.state.tickets[id];
    if (!ticket) throw new LedgerError('no-ticket', `工序牌 ${id} 不存在`);
    return ticket;
  }

  // ---- 命令记录 -------------------------------------------------------------

  rememberCommand(source, record) {
    const id = `${source}:${record.id}`;
    this.state.commands[id] = { source, ...record };
    return this.state.commands[id];
  }

  command(source, id) {
    return this.state.commands[`${source}:${id}`] ?? null;
  }

  // ---- 原台 S 与过渡夹 K -----------------------------------------------------

  occupyS(part, minute) {
    const s = this.state.stationsState.S;
    if (s.occupied && s.part !== part) {
      throw new LedgerError('station-occupied', `原台 S 仍夹着 ${s.part}，不能上 ${part}`);
    }
    s.occupied = true;
    s.part = part;
    s.untilReason = 'awaiting-real-loosen';
    this.fact({ minute, kind: 'stationHeld', part, station: 'S' });
  }

  // 只接受现场 actuallyLoosened 回证；命令 accepted、看到抬起都不提前释放。
  releaseS(part, minute, proof) {
    const s = this.state.stationsState.S;
    if (!s.occupied) return s;
    s.occupied = false;
    s.part = null;
    s.untilReason = null;
    this.fact({ minute, kind: 'stationReleased', part, station: 'S', proof });
    return s;
  }

  // 过渡夹有实体位置回证（keeperReceived）才算接住。
  keeperReceive(part, minute, proof) {
    const k = this.state.keeper;
    if (k.occupant && k.occupant !== part) {
      throw new LedgerError('keeper-full', `过渡夹 ${k.name} 容量 ${k.capacity}，当前夹着 ${k.occupant}`);
    }
    k.occupant = part;
    k.free = false;
    k.receivedAt = minute;
    k.history.push({ part, in: minute, proof, out: null, outProof: null });
    this.fact({ minute, kind: 'keeperReceived', part, clamp: k.name, proof });
  }

  keeperRelease(part, minute, proof) {
    const k = this.state.keeper;
    if (k.occupant !== part) throw new LedgerError('not-in-keeper', `${part} 不在过渡夹里`);
    k.occupant = null;
    k.free = true;
    k.freeAt = minute;
    const slot = k.history.find(h => h.part === part && h.out === null);
    if (slot) { slot.out = minute; slot.outProof = proof; }
    k.queue = k.queue.filter(name => name !== part);
    this.fact({ minute, kind: 'keeperReleased', part, clamp: k.name, proof });
  }
}

export { TICKET_STATUS };
