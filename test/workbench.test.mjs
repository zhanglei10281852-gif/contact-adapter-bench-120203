import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FieldDevice } from '../field-client.mjs';
import { Workbench, PIN_BENCH, STAGING, TICKET_STATUS } from '../workbench.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const sim = join(root, 'field-sim.mjs');
const inputPath = join(root, 'inputs', 'case.json');

async function openSim(configName, stateFile, children) {
  const child = spawn(process.execPath, [sim, join(root, 'inputs', configName), stateFile], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.push(child);
  const lines = createInterface({ input: child.stdout });
  const stopped = once(child, 'exit').then(([code]) => { throw new Error('模拟设备提前退出: ' + code); });
  const [line] = await Promise.race([once(lines, 'line'), stopped]);
  return { child, url: JSON.parse(line).url };
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const down = once(child, 'exit');
  child.kill();
  await down;
}

async function newBench(temp, stateName = 'ledger.json') {
  const input = JSON.parse(await readFile(inputPath, 'utf8'));
  const bench = await Workbench.create({ input, stateFile: join(temp, stateName) });
  return { bench, input };
}

// Node 测试运行器下 assert.rejects 的谓词匹配不稳定，统一用显式 try/catch 校验错误码。
async function expectCode(fn, code) {
  try {
    await fn();
  } catch (error) {
    assert.equal(error.code, code, `期望错误码 ${code}，实际：${error.code ?? error.message}`);
    return error;
  }
  assert.fail(`期望抛出 ${code}，但调用成功了`);
}

async function harness() {
  const temp = await mkdtemp(join(tmpdir(), 'workbench-'));
  const children = [];
  const a = await openSim('station-a.json', join(temp, 'a.json'), children);
  const b = await openSim('station-b.json', join(temp, 'b.json'), children);
  const pin = new FieldDevice(a.url);
  const staging = new FieldDevice(b.url);
  const { bench, input } = await newBench(temp);
  await bench.connect(PIN_BENCH, pin, { station: 'S' });
  await bench.connect(STAGING, staging);
  const cleanup = async () => {
    await Promise.all(children.map(stop));
    await rm(temp, { recursive: true, force: true });
  };
  return { temp, children, pin, staging, bench, input, cleanup };
}

test('过渡夹路线：实收回证后才放 S，B 短读排进窗口，双点只认真试读', async t => {
  const h = await harness();
  t.after(h.cleanup);
  const { bench, pin, staging } = h;

  // 资料吸收：承诺、插单、换头事件、迟到的旧 OR 报告都已进夹簿
  assert.equal(bench.readTicket('one-A').status, TICKET_STATUS.PROMISED);
  assert.equal(bench.readTicket('one-A').boundEvidence.length, 1);
  assert.equal(bench.state.tickets['two-A'].status, TICKET_STATUS.PROMISED);
  assert.equal(bench.state.stations.S.head, 2); // 计划里 20 分已换头
  const lateEvidence = Object.values(bench.state.evidence).find(ev => ev.late);
  assert.ok(lateEvidence && lateEvidence.id.includes('oreportLate'));

  // 接班人签收实际工序（旧编号 one-A 继续有效）
  bench.handover('one-A', 'night-crew', 17);
  assert.equal(bench.readTicket('one-A').crew, 'night-crew');

  // 旧单点承诺足以结清 one（OR 组合支持相容单步）
  bench.closeStep('one-A', 17);
  assert.equal(bench.readTicket('one-A').status, TICKET_STATUS.CLOSED);
  assert.equal(bench.readTicket('one-A').closingEvidence, bench.state.tickets['one-A'].boundEvidence[0]);

  // 换头前没有任何直读时，two 拒绝出凭证
  await expectCode(() => bench.closeStep('two-A', 17), 'two-credential-refused');

  // 设备按钮/命令受理不能提前放松：没有 keeper 实收时 actuallyLoosened 被闸门拦下
  await bench.dispatch(pin, { id: 'loosen-A', verb: 'loosen', subject: 'A' }); // 202 accepted
  const blocked = await expectCode(() => bench.observe(pin, 'loosen', 'loosen-A'), 'release-blocked');
  assert.equal(blocked.code, 'release-blocked');
  assert.equal(bench.state.stationsState.S.occupied, true);
  assert.equal(bench.ledger.hasReceipt(PIN_BENCH, 'loosen'), false); // 被拦回证未标记吸收
  // 重放同一回证仍是同样的拒绝，而不是被当成已吸收
  await expectCode(() => bench.observe(pin, 'loosen', 'loosen-A'), 'release-blocked');

  // 过渡夹独立接住：先接受 receive 动作，再实收 keep18
  await bench.dispatch(staging, { id: 'recv-A', verb: 'receive', subject: 'A' });
  await bench.observe(staging, 'same-5', 'recv-A');
  assert.equal(bench.partLocation('A').state, 'in-keeper');
  assert.equal(bench.partLocation('A').reconnectable, true);

  // 两台设备存在同名回证键 same-5，必须按设备分别记账
  assert.equal(bench.ledger.hasReceipt(STAGING, 'same-5'), true);
  assert.equal(bench.ledger.hasReceipt(PIN_BENCH, 'same-5'), false);

  // 现在原台才允许真实放松
  await bench.observe(pin, 'loosen', 'loosen-A');
  assert.equal(bench.state.stationsState.S.occupied, false);

  // 换头台的换头回证（与过渡夹 same-5 同名，互不污染）
  await bench.dispatch(pin, { id: 'ack-2', verb: 'change-head', subject: 'S' });
  await bench.observe(pin, 'same-5', 'ack-2');
  assert.equal(bench.ledger.hasReceipt(PIN_BENCH, 'same-5'), true);
  assert.equal(bench.state.stations.S.head, 2);

  // S 腾出后 B 的 30 秒旧头短读窗口可行（19→20 共 60 秒）
  const plan = bench.planKeeper(19);
  assert.equal(plan.b.feasible, true);
  assert.equal(plan.b.requiredSeconds, 30);
  // 原位路线下 B 排不进去
  assert.equal(bench.planInPlace(19).b.feasible, false);

  // C 只有 keeper 相容，排队等夹位；容量 1，最早进入时刻要等 A 让出
  assert.equal(plan.c.earliest > plan.keeperIn.earliest, true);
  const hold = bench.state.tickets['hold-C'];
  await expectCode(() => bench.closeStep(hold.id, 19), 'hold-without-receipt');

  // A 重新定位后试读：先派 trial，直读回证登记新姿态 reseat-A（与旧 upright 证据分开）
  await bench.dispatch(pin, { id: 'trial-A', verb: 'trial', subject: 'A' });
  await bench.observe(pin, 'pin-pq', 'trial-A');
  const ticket = bench.state.tickets['two-A'];
  assert.deepEqual(ticket.trialPostures, ['reseat-A']);
  const verification = bench.verifyNext('A', 'reseat-A', 30);
  assert.equal(verification.dualReady, true);
  assert.ok(verification.legacySinglePointEvidence.every(ev => ev.coverage.p === true || ev.coverage.q === undefined));
  bench.closeStep('two-A', 30);
  assert.ok(bench.state.tickets['two-A'].credential.evidenceId.endsWith('pin-pq'));

  // 姿态对不回：必须重领试读，旧证不能顶替
  await expectCode(() => bench.verifyNext('A', 'tilted', 31), 'retrial-required');
  assert.equal(bench.state.tickets['two-A'].status, TICKET_STATUS.CLOSED); // 已结清的不受影响

  // 过渡夹放回 A，随后交下一站
  await bench.dispatch(staging, { id: 'out-A', verb: 'release', subject: 'A' });
  await bench.observe(staging, 'clamp-out', 'out-A');
  assert.equal(bench.state.keeper.free, true);
  assert.equal(bench.state.keeper.occupant, null);
  bench.dispatchOut('A', 32);
  assert.equal(bench.partLocation('A').state, 'next-station');

  // 重放幂等：再拉一次设备事件不会重复吸收
  const secondDrain = await bench.drain(PIN_BENCH);
  assert.deepEqual(secondDrain.filter(Boolean), []);
});

test('hold 工序：过渡夹实收才算接住，夹位占着时第二件被容量挡住', async t => {
  const h = await harness();
  t.after(h.cleanup);
  const { bench, staging } = h;

  // clampFree 先报空夹
  await bench.observe(staging, 'free');
  assert.equal(bench.state.keeper.compatible.includes('C'), true);

  await bench.dispatch(staging, { id: 'recv-A2', verb: 'receive', subject: 'A' });
  await bench.observe(staging, 'same-5', 'recv-A2');
  assert.equal(bench.state.keeper.occupant, 'A');

  // 容量 1：C 的实收动作即便设备接受，夹簿也拒绝第二件
  await bench.dispatch(staging, { id: 'recv-C', verb: 'receive', subject: 'C' });
  // 构造 C 的实收回证需要面板支持，这里直接验证夹簿容量闸门
  await expectCode(() => bench.ledger.keeperReceive('C', 19, 'keep19'), 'keeper-full');
});

test('设备重启：序号从 1 重来也不改变夹簿，恢复未做工序与开工方', async t => {
  const h = await harness();
  t.after(h.cleanup);
  const { bench, pin, staging, temp } = h;

  await bench.dispatch(staging, { id: 'recv-A3', verb: 'receive', subject: 'A' });
  await bench.observe(staging, 'same-5', 'recv-A3');
  const before = bench.recover();
  assert.ok(before.unfinished.some(u => u.ticket === 'two-A'));

  // 换头台掉线重启，新代 boot=2、序号重新从 1 开始
  await pin.panelReboot();
  const drained = await bench.drain(PIN_BENCH); // 触发 409 后跟新 boot
  assert.deepEqual(drained, []);
  assert.equal(bench.state.devices[PIN_BENCH].boot, 2);

  // 即便重新看见一条同序号亮灯（seq 1），业务身份仍是 source+key，夹簿事实不变
  const after = bench.recover();
  assert.deepEqual(
    after.unfinished.map(u => u.ticket).sort(),
    before.unfinished.map(u => u.ticket).sort(),
  );
  assert.equal(after.keeper.occupant, 'A');
  assert.equal(after.stationS.occupied, true);
  const two = after.unfinished.find(u => u.ticket === 'two-A');
  assert.equal(two.nextActor, 'dual-point-crew');

  // 从落盘文件重建工作台：证据、票、回证全部保留
  const input = JSON.parse(await readFile(inputPath, 'utf8'));
  const rebuilt = await Workbench.create({ input, stateFile: join(temp, 'ledger.json') });
  const recovered = rebuilt.recover();
  assert.ok(recovered.receipts.includes(`${STAGING}:same-5`));
  assert.ok(recovered.unfinished.some(u => u.ticket === 'one-B'));
  assert.equal(rebuilt.readTicket('one-A').head, 1); // 旧编号旧承诺字段没丢
});

test('lines 与 object 两种报文都能解析，设备序号仅在本设备内有意义', async t => {
  const h = await harness();
  t.after(h.cleanup);
  const { bench, pin, staging } = h;

  await bench.observe(staging, 'free');      // lines 设备
  await bench.observe(pin, 'pin-light');     // object 设备
  const orEv = Object.values(bench.state.evidence).find(ev => ev.source.device === PIN_BENCH && ev.anyLit);
  assert.ok(orEv);
  assert.deepEqual(orEv.coverage, {}); // eitherLit 仍然无法逐点确认
  assert.equal(bench.ledger.hasReceipt(STAGING, 'free'), true);
});

test('改派未完成部分不结清证据，已结清的牌不能改派', async t => {
  const h = await harness();
  t.after(h.cleanup);
  const { bench } = h;

  bench.handover('one-B', 'day-crew', 19);
  const moved = bench.reassign('one-B', 'night-crew', 19, '等 S 腾出');
  assert.equal(moved.status, TICKET_STATUS.REASSIGNED);
  assert.equal(bench.readTicket('one-B').closingEvidence, null);

  bench.closeStep('one-A', 17);
  const reassignError = await expectCode(() => bench.reassign('one-A', 'x', 18), 'reassign-closed');
  assert.equal(reassignError.code, 'reassign-closed');
});

test('B 的 30 秒旧头短读：带实测保持的单点证据可结清，短于门槛被拒', async t => {
  const h = await harness();
  t.after(h.cleanup);
  const { bench } = h;

  // 15 秒短读：保持因子失败，不能结清
  const tooShort = bench.recordShortRead({
    part: 'B', generation: 1, posture: 'upright', point: 'p', holdSeconds: 15, minute: 19,
    source: { device: PIN_BENCH, key: 'b-short-15', station: 'S' },
  });
  await expectCode(() => bench.closeStep('one-B', 19, { evidenceId: tooShort.id }), 'step-cannot-close');

  // 30 秒短读（secondsToComplete）：四因子全过，结清
  const ok = bench.recordShortRead({
    part: 'B', generation: 1, posture: 'upright', point: 'p', holdSeconds: 30, minute: 19,
    source: { device: PIN_BENCH, key: 'b-short-30', station: 'S' },
  });
  bench.closeStep('one-B', 19, { evidenceId: ok.id });
  assert.equal(bench.readTicket('one-B').status, TICKET_STATUS.CLOSED);

  // 单点短读永远不能充当 two 的双点凭证
  await expectCode(() => bench.closeStep('two-A', 19), 'two-credential-refused');
});

test('独立台 T 的模件 D 单独建票，与 S 的序号/接头代次互不混用', async t => {
  const h = await harness();
  t.after(h.cleanup);
  const { bench } = h;

  const ticket = bench.openIndependentTicket({
    part: 'D', step: 'one', station: 'T', posture: 'upright', head: 9, minute: 21,
  });
  assert.equal(ticket.origin, 'independent');
  assert.equal(bench.state.stations.T.independent, true);
  await expectCode(
    () => bench.openIndependentTicket({ part: 'X', step: 'one', station: 'S', minute: 21 }),
    'not-independent',
  );
});

test('迟到旧代报告与两条同灯亮灯都不能升级成双点，也不改写承诺绑定', async t => {
  const h = await harness();
  t.after(h.cleanup);
  const { bench } = h;

  const ors = Object.values(bench.state.evidence).filter(ev => ev.kind === 'or');
  assert.equal(ors.length, 4); // 单点承诺 + 两条 eitherLit + 一条迟到报告
  // eitherLit 与迟到报告都没有逐点覆盖，重复亮灯不扩大覆盖
  assert.ok(ors.filter(ev => ev.kind === 'or' && ev.id !== 'plan:witness:A:p')
    .every(ev => Object.keys(ev.coverage).length === 0 && ev.anyLit === true));
  assert.ok(ors.find(ev => ev.late)?.id.includes('oreportLate'));
  // two 票不绑定任何旧证据；one-A 的承诺只绑定已知姿态单点证据
  assert.deepEqual(bench.state.tickets['two-A'].boundEvidence, []);
  assert.deepEqual(bench.state.tickets['one-A'].boundEvidence, ['plan:witness:A:p']);
});

test('交下一站只把最后一道标 done-out，前序已结清步骤保留 closed', async t => {
  const h = await harness();
  t.after(h.cleanup);
  const { bench, pin, staging } = h;

  bench.handover('one-A', 'night-crew', 17);
  bench.closeStep('one-A', 17);
  await bench.dispatch(staging, { id: 'recv-A9', verb: 'receive', subject: 'A' });
  await bench.observe(staging, 'same-5', 'recv-A9');
  await bench.dispatch(pin, { id: 'loosen-A9', verb: 'loosen', subject: 'A' });
  await bench.observe(pin, 'loosen', 'loosen-A9');
  await bench.dispatch(pin, { id: 'trial-A9', verb: 'trial', subject: 'A' });
  await bench.observe(pin, 'pin-pq', 'trial-A9');
  bench.closeStep('two-A', 30);
  await bench.dispatch(staging, { id: 'out-A9', verb: 'release', subject: 'A' });
  await bench.observe(staging, 'clamp-out', 'out-A9');
  bench.dispatchOut('A', 32);

  assert.equal(bench.readTicket('one-A').status, TICKET_STATUS.CLOSED);
  assert.equal(bench.readTicket('two-A').status, TICKET_STATUS.DONE_OUT);
  assert.equal(bench.partLocation('A').state, 'next-station');
});
