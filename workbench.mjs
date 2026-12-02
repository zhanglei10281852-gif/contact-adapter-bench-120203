// 交班工作台：把规则内核、现场客户端与权威夹簿串起来。
// 两种台面（旧 OR 触点台 S、独立转接头台 T）都能发起试读、交接实际工序、确认放松；
// 过渡夹 K 的实收/放回走独立设备，派工通过项目实际资料（case.json）下发。

import { Ledger, TICKET_STATUS, freshState } from './ledger.mjs';
import { BootConflict, FieldDevice, normalizeRow } from './field-client.mjs';
import {
  STEP_SPECS, RuleError, MINUTE, bShortReadWindow, dualCredential, evaluateEvidence,
  keeperSlot, nextPoseCheck, directEvidence, orEvidence, singlePointWitness,
} from './rules.mjs';

const PIN_BENCH = 'pin-bench';
const STAGING = 'staging-clamp';

export class Workbench {
  constructor(ledger, input) {
    this.ledger = ledger;
    this.input = input;
    this.devices = new Map(); // source -> FieldDevice
  }

  static async create({ input, stateFile = null }) {
    const ledger = await Ledger.open(stateFile, input);
    const bench = new Workbench(ledger, input);
    if (ledger.state.planEvents.length === 0) bench.seedPlan();
    await ledger.persist();
    return bench;
  }

  get state() { return this.ledger.state; }

  // ---- 计划资料吸收（派工以项目实际下发为准） --------------------------------

  seedPlan() {
    const { control, stations, orders } = this.input;
    // 初始上夹：A 在 S 上
    for (const [part, info] of Object.entries(this.input.parts)) {
      if (info.on === 'S') this.ledger.occupyS(part, 0);
    }
    // 工序牌沿用的旧单点承诺证据 [A,1,upright,p,15]
    const witness = singlePointWitness(control.singlePointWitness);
    this.ledger.addEvidence(witness);

    for (const ev of this.input.events) {
      this.state.planEvents.push(ev);
      const [minute, kind] = ev;
      if (kind === 'or' || kind === 'oreportLate') {
        const [, , station, generation, posture, lit] = ev;
        this.ledger.addEvidence(orEvidence({
          station, generation, posture, minute, lit,
          late: kind === 'oreportLate',
          source: { device: 'plan', key: `${kind}-${station}-${minute}` },
        }));
      } else if (kind === 'commit') {
        const [, , part, step] = ev;
        const station = this.input.parts[part].on;
        const ticket = this.ledger.ensureTicket({
          part, step, minute,
          posture: station ? stations[station].posture : null,
          allowedPostures: station ? [stations[station].posture] : [],
          head: station ? stations[station].head : null,
          origin: 'commit',
        });
        // 旧承诺只绑定它自己那一道单步
        if (part === control.singlePointWitness[0]) ticket.boundEvidence.push(witness.id);
        this.ledger.fact({ minute, kind: 'commitment', ticket: ticket.id, boundEvidence: [...ticket.boundEvidence] });
      } else if (kind === 'request') {
        const [, , part, step] = ev;
        const order = orders[part] ?? {};
        const onStation = order.station ?? this.input.parts[part].on;
        const posture = onStation && stations[onStation] ? stations[onStation].posture : null;
        this.ledger.ensureTicket({
          part, step, minute,
          posture,
          allowedPostures: posture ? [posture] : [],
          head: onStation && stations[onStation] ? stations[onStation].head : null,
          origin: 'request',
        });
        this.ledger.fact({ minute, kind: 'rushRequest', part, step });
      } else if (kind === 'headAdopted') {
        const [, , station, generation] = ev;
        stations[station].head = generation;
        this.ledger.fact({ minute, kind: 'headAdopted', station, generation });
      }
    }
    // 双点工序允许的重定位姿态，在试读命令被接受后登记（见 ingest 的 directRead）。
    for (const ticket of Object.values(this.state.tickets)) {
      ticket.trialPostures = ticket.trialPostures ?? [];
    }
  }

  // ---- 设备连接与事件吸收 ----------------------------------------------------

  async connect(source, device, { station = null } = {}) {
    const info = await device.identify();
    if (info.source !== source) throw new RuleError('device-source-mismatch', `${source} 与设备自报 ${info.source} 不一致`);
    this.ledger.registerDevice(source, { ...info, url: device.baseUrl, station });
    this.devices.set(source, device);
    await this.ledger.persist();
    return info;
  }

  // 拉取设备新事件并吸收。返回吸收的行；重启后游标跟随新 boot，旧代未重送的内容以夹簿为准。
  async drain(source) {
    const device = this.devices.get(source);
    if (!device) throw new RuleError('not-connected', `设备 ${source} 未连接`);
    // 先探测代次：空设备的 /events 不会返回任何行，重启只能靠 /device 的 boot 发现。
    const info = await device.identify();
    const knownBoot = this.state.devices[source]?.boot ?? info.boot;
    if (info.boot !== knownBoot) {
      this.ledger.deviceBooted(source, info.boot);
      await device.resetCursor(info.boot);
      this.ledger.fact({ minute: null, kind: 'deviceRebooted', source, boot: info.boot });
    }
    const absorbed = [];
    for (;;) {
      let rows;
      try {
        rows = await device.fetchEvents({ limit: 16 });
      } catch (error) {
        if (error instanceof BootConflict) {
          this.ledger.deviceBooted(source, error.newBoot);
          await device.resetCursor(error.newBoot);
          await this.ledger.persist();
          this.ledger.fact({ minute: null, kind: 'deviceRebooted', source, boot: error.newBoot });
          continue; // 新代从 seq 1 重新读，但业务身份仍是 source+key
        }
        throw error;
      }
      if (rows.length === 0) break;
      for (const row of rows) absorbed.push(await this.ingest(source, normalizeRow(row, source)));
      if (rows.length < 16) break;
    }
    await this.ledger.persist();
    return absorbed;
  }

  async ingest(source, row) {
    // 同一设备同一回证键幂等；不同设备同名 key（如两台都有 same-5）互不覆盖。
    if (this.ledger.hasReceipt(source, row.key)) return null;
    const p = row.payload ?? {};
    // 先做闸门校验：被拦下的回证不标记吸收，之后可经事件流重新处理。
    if (row.kind === 'actuallyLoosened') this.guardReleaseAllowed(p.part);
    switch (row.kind) {
      case 'eitherLit':
        this.ledger.addEvidence(orEvidence({
          station: p.station, generation: p.generation, posture: p.posture,
          minute: row.minute, source: { device: source, key: row.key },
        }));
        break;
      case 'headAdopted':
        this.state.stations[p.station].head = p.generation;
        this.ledger.fact({ minute: row.minute, kind: 'headAdopted', station: p.station, generation: p.generation, source: row.key });
        break;
      case 'directRead': {
        const station = this.state.devices[source]?.station ?? null;
        const ev = directEvidence({
          part: p.part, station, generation: p.head, posture: p.pose,
          readings: p.readings, minute: row.minute,
          source: { device: source, key: row.key },
        });
        this.ledger.addEvidence(ev);
        // 试读命令与直读绑定后，登记该模件的新姿态；旧单点证据不并入这个姿态。
        if (p.command) {
          const cmd = this.ledger.command(source, p.command);
          if (cmd?.verb === 'trial') {
            for (const ticket of Object.values(this.state.tickets)) {
              if (ticket.part === p.part && ticket.step === 'two') {
                if (!ticket.trialPostures.includes(p.pose)) ticket.trialPostures.push(p.pose);
              }
            }
          }
        }
        break;
      }
      case 'actuallyLoosened':
        this.ledger.releaseS(p.part, row.minute, p.proof);
        break;
      case 'clampFree':
        this.state.keeper.free = true;
        this.state.keeper.compatible = p.compatible;
        this.ledger.fact({ minute: row.minute, kind: 'clampFree', clamp: p.station, compatible: p.compatible });
        break;
      case 'keeperReceived':
        this.ledger.keeperReceive(p.part, row.minute, p.proof);
        break;
      case 'keeperReleased':
        this.ledger.keeperRelease(p.part, row.minute, p.proof);
        break;
      case 'nextShiftReady':
        this.ledger.fact({ minute: row.minute, kind: 'nextShiftReady', job: p.job, incomingCrew: p.incomingCrew });
        break;
      default:
        this.ledger.fact({ minute: row.minute, kind: 'unmapped:' + row.kind, source: row.key });
    }
    this.ledger.markReceipt(source, row.key, row);
    await this.syncCommandPhase(source);
    await this.ledger.persist();
    return row;
  }

  // 原台释放闸门：过渡夹独立接住之前，即便看到抬起/命令被接受也不能放。
  guardReleaseAllowed(part) {
    const unfinishedTwo = this.state.tickets[`two-${part}`];
    const keeperHolds = this.state.keeper.occupant === part;
    if (unfinishedTwo && unfinishedTwo.status !== TICKET_STATUS.CLOSED && !keeperHolds) {
      throw new RuleError('release-blocked',
        `${part} 的双点工序未结清且过渡夹未独立接住，原台不得放松`,
        { ticket: unfinishedTwo.id, keeperOccupant: this.state.keeper.occupant });
    }
  }

  async syncCommandPhase(source) {
    const device = this.devices.get(source);
    if (!device) return;
    const records = await device.listCommands();
    for (const record of records) this.ledger.rememberCommand(source, record);
  }

  // ---- 派工命令（accepted 只是受理，observed 才附现场回证） ---------------------

  async dispatch(device, { id, verb, subject }) {
    const { retried, record } = await device.sendCommand({ id, verb, subject });
    this.ledger.rememberCommand(device.device.source, record);
    await this.ledger.persist();
    return { retried, record };
  }

  // 演练面板出回证：业务侧只观察，回证与已接受动作的匹配由设备和夹簿双重把关。
  async observe(device, key, commandId) {
    const row = await device.panelReport(key, commandId);
    const source = device.device.source;
    await this.ingest(source, normalizeRow(row, source));
    return row;
  }

  // ---- 接班端操作 -----------------------------------------------------------

  // 签收实际工序：承诺不因换头显示而丢失，工序牌按旧编号继续查。
  handover(ticketId, crew, minute) {
    const ticket = this.ledger.ticket(ticketId);
    if (![TICKET_STATUS.PROMISED, TICKET_STATUS.HANDED].includes(ticket.status)) {
      throw new RuleError('handover-refused', `工序牌 ${ticketId} 状态 ${ticket.status} 不能签收`, { status: ticket.status });
    }
    ticket.status = TICKET_STATUS.HANDED;
    ticket.crew = crew;
    this.ledger.fact({ minute, kind: 'handoverSigned', ticket: ticketId, crew });
    return ticket;
  }

  // 把完成的一步结清。one 用四因子评估合格证据；two 必须出双点凭证；hold 靠过渡夹实收。
  closeStep(ticketId, minute, { evidenceId = null } = {}) {
    const ticket = this.ledger.ticket(ticketId);
    if (ticket.status === TICKET_STATUS.CLOSED) return ticket;
    if (ticket.status === TICKET_STATUS.BLOCKED) {
      throw new RuleError('blocked-need-retrial', `${ticketId} 已要求重领试读，先完成新试读再结清`);
    }
    const spec = STEP_SPECS[ticket.step];
    if (ticket.step === 'hold') {
      if (this.state.keeper.occupant !== ticket.part) {
        throw new RuleError('hold-without-receipt', `${ticket.part} 没有过渡夹实收回证，不能结清 hold`, {
          keeperOccupant: this.state.keeper.occupant,
        });
      }
      const slot = this.state.keeper.history.find(h => h.part === ticket.part && h.out === null);
      ticket.closingEvidence = { kind: 'keeperReceived', proof: slot?.proof, clamp: this.state.keeper.name };
    } else if (ticket.step === 'two') {
      const ctx = this.evaluationContext(ticket);
      const winner = dualCredential(this.ledger.evidenceOf(ticket.part), ctx);
      ticket.credential = { evidenceId: winner.evidenceId, factors: winner.factors, at: minute };
      ticket.closingEvidence = winner.evidenceId;
    } else {
      const ctx = this.evaluationContext(ticket);
      const pool = evidenceId
        ? [this.state.evidence[evidenceId]].filter(Boolean)
        : Object.values(this.state.evidence).filter(ev =>
          ev.part === ticket.part || (ev.part === null && ev.station === 'S'));
      const evaluated = pool.map(ev => evaluateEvidence(ev, spec, ctx));
      const winner = evaluated.find(result => result.usable);
      if (!winner) {
        throw new RuleError('step-cannot-close', `${ticketId} 没有通过四因子的证据`, {
          evaluated: evaluated.map(e => ({ evidenceId: e.evidenceId, reasons: e.reasons })),
        });
      }
      ticket.closingEvidence = winner.evidenceId;
    }
    ticket.status = TICKET_STATUS.CLOSED;
    this.ledger.fact({ minute, kind: 'stepClosed', ticket: ticketId, evidence: ticket.closingEvidence });
    return ticket;
  }

  evaluationContext(ticket) {
    const head = this.state.stations.S.head;
    return {
      part: ticket.part,
      generation: ticket.step === 'two' ? head : ticket.head,
      posture: ticket.posture,
      allowedPostures: [...new Set([...ticket.allowedPostures, ...(ticket.trialPostures ?? [])])],
      requiredPoints: this.input.heads[String(head)]?.points ?? ['p', 'q'],
      boundIds: [...ticket.boundEvidence],
    };
  }

  // 继续验证下一步：旧单点证据与新姿态试读分开；姿态对不回则挂起并要求重领试读。
  // 已结清的票保持 closed，只返回重领结论，不回改状态。
  verifyNext(part, posture, minute) {
    const ticket = this.ledger.ticket(`two-${part}`);
    const registered = new Set([...ticket.allowedPostures, ...(ticket.trialPostures ?? [])]);
    if (!registered.has(posture)) {
      if (ticket.status !== TICKET_STATUS.CLOSED) {
        ticket.status = TICKET_STATUS.BLOCKED;
        ticket.note = `姿态 ${posture} 对不回，需要重领试读`;
      }
      this.ledger.fact({ minute, kind: 'retrialRequired', ticket: ticket.id, posture });
      throw new RuleError('retrial-required', `${part} 姿态 ${posture} 无法对回，重领试读`, { registered: [...registered] });
    }
    const ctx = this.evaluationContext(ticket);
    const direct = this.ledger.evidenceOf(part).filter(ev => ev.kind === 'direct' && ev.posture === posture);
    const results = direct.map(ev => evaluateEvidence(ev, STEP_SPECS.two, ctx));
    const oldSingle = this.ledger.evidenceOf(part).filter(ev => ev.kind === 'or');
    return {
      ticket: ticket.id,
      posture,
      newTrialEvidence: results,
      // 旧单点证据单独列出，明确不参与双点凭证
      legacySinglePointEvidence: oldSingle.map(ev => ({ evidenceId: ev.id, coverage: ev.coverage, late: ev.late })),
      dualReady: results.some(r => r.usable),
    };
  }

  // 改派未完成部分（不结清、不动证据）。
  reassign(ticketId, to, minute, note = null) {
    const ticket = this.ledger.ticket(ticketId);
    if (ticket.status === TICKET_STATUS.CLOSED) {
      throw new RuleError('reassign-closed', `${ticketId} 已结清，不能改派`);
    }
    ticket.status = TICKET_STATUS.REASSIGNED;
    ticket.crew = to;
    ticket.note = note;
    this.ledger.fact({ minute, kind: 'reassigned', ticket: ticketId, to, note });
    return ticket;
  }

  // 已交下一站。只把该模件当前最后一道票标成出站，已结清的前序票保留 closed。
  dispatchOut(part, minute) {
    const partTickets = Object.values(this.state.tickets).filter(t => t.part === part);
    for (const ticket of partTickets) {
      if (ticket.status !== TICKET_STATUS.CLOSED) {
        throw new RuleError('out-with-unfinished', `${part} 还有未结清工序牌 ${ticket.id}`);
      }
    }
    this.input.parts[part].on = 'next-station';
    const order = this.input.parts[part].order;
    const lastStep = order[order.length - 1];
    this.ledger.ticket(`${lastStep}-${part}`).status = TICKET_STATUS.DONE_OUT;
    this.ledger.fact({ minute, kind: 'dispatchedOut', part });
  }

  // 登记一次带实测保持时间的单点短读（B 在原台 S、换头前的 30 秒短读）。
  // 证据绑定到具体工序牌，只支持该单步，不能升级成双点凭证。
  recordShortRead({ part, step = 'one', generation, posture, point, holdSeconds, minute, source }) {
    const ev = singlePointWitness([part, generation, posture, point, holdSeconds / MINUTE], {
      id: source ? `${source.device}:${source.key}` : `short:${part}:${minute}`,
      station: source?.station ?? 'S',
      minute, ...source,
    });
    this.ledger.addEvidence(ev);
    const ticket = this.ledger.ensureTicket({ part, step, minute, posture, head: generation, origin: 'short-read' });
    if (!ticket.boundEvidence.includes(ev.id)) ticket.boundEvidence.push(ev.id);
    this.ledger.fact({ minute, kind: 'shortRead', ticket: ticket.id, evidence: ev.id, holdSeconds });
    return ev;
  }

  // 独立现场设备（T 台）上的模件（如 D）：与 S 的序号空间完全独立，单独建票。
  openIndependentTicket({ part, step, station, posture, head, minute }) {
    const deviceStation = this.state.stations[station];
    if (!deviceStation?.independent) {
      throw new RuleError('not-independent', `${station} 不是独立现场设备`, { station });
    }
    return this.ledger.ensureTicket({ part, step, minute, posture, allowedPostures: posture ? [posture] : [], head, origin: 'independent' });
  }

  // ---- 路线与窗口查询 --------------------------------------------------------

  // 原位交班：S 一直留到 two 接得上；B 的换头前短读将无处安排。
  planInPlace(nowMinute) {
    const order = this.input.orders.B;
    const sFreeAt = Number.POSITIVE_INFINITY; // A 不走，S 不空
    const b = bShortReadWindow(order, this.state.resources, Number.MAX_SAFE_INTEGER);
    return {
      route: 'in-place',
      now: nowMinute,
      stationS: { occupiedBy: 'A', freeAt: null },
      b: { ...b, feasible: false, reason: 'S 在换头前不空，30 秒短读排不进' },
      keeper: { used: false },
    };
  }

  // 过渡夹路线：K 实收后腾 S，B 做旧头短读，C 排队等夹位；A 重定位后完整复验双点。
  planKeeper(nowMinute) {
    const res = this.state.resources;
    const aSlot = keeperSlot({
      part: 'A', canStart: 0, due: this.input.orders.A.twoDue,
      freeAtMinute: this.state.keeper.freeAt,
      transferToKeeperMinutes: res.transferTime.toKeeper, nowMinute,
    });
    const b = bShortReadWindow(this.input.orders.B, res, aSlot.earliest);
    const cSlot = keeperSlot({
      part: 'C', canStart: this.input.orders.C.canStart, due: this.input.orders.C.due,
      freeAtMinute: this.state.keeper.freeAt || aSlot.earliest,
      transferToKeeperMinutes: res.transferTime.toKeeper, nowMinute,
    });
    return {
      route: 'keeper',
      now: nowMinute,
      keeperIn: aSlot,
      b,
      c: cSlot,
      poseChecks: res.poseCheckAvailable.map(minute => ({ minute, slot: nextPoseCheck([minute], nowMinute) })),
    };
  }

  // 模件位置三态：确实还在夹着 / 已入过渡夹且可重新接 / 已交下一站。
  partLocation(part) {
    if (this.input.parts[part]?.on === 'next-station' ||
      Object.values(this.state.tickets).some(t => t.part === part && t.status === TICKET_STATUS.DONE_OUT)) {
      return { part, state: 'next-station', reconnectable: false };
    }
    if (this.state.keeper.occupant === part) {
      return { part, state: 'in-keeper', clamp: this.state.keeper.name, reconnectable: true, receivedAt: this.state.keeper.receivedAt };
    }
    const slot = this.state.keeper.history.find(h => h.part === part && h.out !== null);
    if (slot) {
      const s = this.state.stationsState.S;
      if (s.occupied && s.part === part) return { part, state: 'held-on-S', station: 'S', reconnectable: true };
      return { part, state: 'reseated', lastKeeperProof: slot.outProof, reconnectable: true };
    }
    if (this.state.stationsState.S.occupied && this.state.stationsState.S.part === part) {
      return { part, state: 'held-on-S', station: 'S', reconnectable: true };
    }
    return { part, state: 'unknown', reconnectable: false };
  }

  // 工序牌读回：旧编号、已做哪一步、允许姿态、承诺证据都保留。
  readTicket(ticketId) {
    const ticket = this.ledger.ticket(ticketId);
    return {
      ticket: ticket.id,
      part: ticket.part,
      step: ticket.step,
      posture: ticket.posture,
      head: ticket.head,
      status: ticket.status,
      allowedPostures: ticket.allowedPostures,
      trialPostures: ticket.trialPostures ?? [],
      boundEvidence: ticket.boundEvidence,
      closingEvidence: ticket.closingEvidence,
      credential: ticket.credential,
      crew: ticket.crew,
    };
  }

  // 掉线恢复：从夹簿重建未做工序、定位证明和后面谁能开工。设备同序号亮灯不作为身份。
  recover() {
    const unfinished = Object.values(this.state.tickets)
      .filter(t => ![TICKET_STATUS.CLOSED, TICKET_STATUS.DONE_OUT].includes(t.status))
      .map(t => ({
        ticket: t.id, status: t.status, crew: t.crew,
        boundEvidence: t.boundEvidence,
        allowedPostures: [...t.allowedPostures, ...(t.trialPostures ?? [])],
        nextActor: this.nextActor(t),
      }));
    return {
      unfinished,
      stationS: { ...this.state.stationsState.S },
      keeper: { name: this.state.keeper.name, occupant: this.state.keeper.occupant, free: this.state.keeper.free, queue: this.state.keeper.queue },
      devices: Object.fromEntries(Object.entries(this.state.devices).map(([source, d]) => [source, { boot: d.boot, after: d.after }])),
      receipts: Object.keys(this.state.receipts).sort(),
      facts: this.state.facts.length,
    };
  }

  nextActor(ticket) {
    if (ticket.step === 'hold') return `keeper:${this.state.keeper.name}`;
    if (ticket.step === 'two') return 'dual-point-crew';
    if (this.input.orders[ticket.part]?.station === 'S') return 'single-point-crew@S';
    return 'single-point-crew';
  }
}

export { PIN_BENCH, STAGING, TICKET_STATUS };
