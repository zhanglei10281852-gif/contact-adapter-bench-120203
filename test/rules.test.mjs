import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  STEP_SPECS, RuleError, bShortReadWindow, directEvidence, dualCredential, evaluateEvidence,
  keeperSlot, nextPoseCheck, orEvidence, singlePointWitness,
} from '../rules.mjs';

const ctxTwo = {
  part: 'A', generation: 2, posture: 'reseat-A',
  allowedPostures: ['reseat-A'], requiredPoints: ['p', 'q'], boundIds: [],
};

test('旧 OR 台证据：只知道至少一点亮，覆盖因子无法逐点确认', () => {
  const ev = orEvidence({ station: 'S', generation: 1, posture: 'upright', minute: 2 });
  const one = evaluateEvidence(ev, STEP_SPECS.one, { part: 'A', allowedPostures: ['upright'], boundIds: [ev.id] });
  assert.equal(one.usable, true); // 可支持相容单步
  assert.deepEqual(one.factors.coverage.confirmed, []);

  const two = evaluateEvidence(ev, STEP_SPECS.two, ctxTwo);
  assert.equal(two.usable, false);
  assert.ok(two.reasons.includes('generation:mismatch')); // gen1 对不上 two 要求的 gen2
  assert.ok(two.reasons.includes('coverage:insufficient'));
  assert.equal(two.factors.generation.actual, 1);
});

test('两段同样的亮灯仍然只有 anyLit，不会凑成双点', () => {
  const e1 = orEvidence({ station: 'S', generation: 1, posture: 'upright', minute: 2, source: { device: 'd', key: 'k1' } });
  const e2 = orEvidence({ station: 'S', generation: 1, posture: 'upright', minute: 3, source: { device: 'd', key: 'k2' } });
  for (const ev of [e1, e2]) assert.deepEqual(ev.coverage, {});
  assert.throws(() => dualCredential([e1, e2], ctxTwo), RuleError);
});

test('新直读头：同一条记录逐点覆盖 p、q 才出双点凭证；缺一点即拒', () => {
  const good = directEvidence({
    part: 'A', station: 'S', generation: 2, posture: 'reseat-A',
    readings: { p: true, q: true }, minute: 30, source: { device: 'pin-bench', key: 'pin-pq' },
  });
  const winner = dualCredential([good], ctxTwo);
  assert.equal(winner.usable, true);

  const half = directEvidence({
    part: 'A', station: 'S', generation: 2, posture: 'reseat-A',
    readings: { p: true, q: false }, minute: 31, source: { device: 'pin-bench', key: 'pin-p' },
  });
  assert.throws(() => dualCredential([half], ctxTwo), /双点/);
});

test('旧单点证据不能给新姿态出双点凭证，即使与新试读混在一起也只分开列示', () => {
  const witness = singlePointWitness(['A', 1, 'upright', 'p', 15]);
  const newPose = directEvidence({
    part: 'A', generation: 2, posture: 'reseat-A',
    readings: { p: true, q: false }, minute: 30, source: { device: 'pin-bench', key: 'x' },
  });
  let caught;
  assert.throws(() => dualCredential([witness, newPose], ctxTwo), error => {
    caught = error;
    return error instanceof RuleError;
  });
  assert.equal(caught.code, 'two-credential-refused');
  assert.equal(caught.details.candidates.length, 1); // 旧 OR 证据根本不进入直读候选
});

test('姿态对不回：姿态因子失败，结论是重领试读而不是沿用旧证', () => {
  const ev = directEvidence({
    part: 'A', generation: 2, posture: 'tilted',
    readings: { p: true, q: true }, minute: 30, source: { device: 'd', key: 'k' },
  });
  const result = evaluateEvidence(ev, STEP_SPECS.two, ctxTwo);
  assert.equal(result.factors.posture.ok, false);
  assert.ok(result.reasons.includes('posture:mismatch'));
});

test('代次因子：迟到的旧代报告不支持新决定；被工序牌绑定的旧承诺只支持原单步', () => {
  const late = orEvidence({ station: 'S', generation: 1, posture: 'upright', minute: 23, late: true });
  const unbound = evaluateEvidence(late, STEP_SPECS.one, { part: 'A', allowedPostures: ['upright'], boundIds: [] });
  assert.ok(unbound.reasons.includes('generation:late'));
  const bound = evaluateEvidence(late, STEP_SPECS.one, { part: 'A', allowedPostures: ['upright'], boundIds: [late.id] });
  assert.equal(bound.factors.generation.ok, true);
});

test('实测保持时间：30 秒短读达标，更短则保持因子失败；two 不设门槛仍输出因子', () => {
  const short = singlePointWitness(['B', 1, 'upright', 'p', 0.25]); // 15 秒
  const ok = singlePointWitness(['B', 1, 'upright', 'p', 0.5]);     // 30 秒
  const ctx = { part: 'B', allowedPostures: ['upright'], boundIds: [] };
  assert.ok(evaluateEvidence(short, STEP_SPECS.one, ctx).reasons.includes('hold:too-short'));
  const pass = evaluateEvidence(ok, STEP_SPECS.one, ctx);
  assert.equal(pass.factors.hold.ok, true);
  assert.equal(pass.factors.hold.requiredSeconds, 30);

  const direct = directEvidence({
    part: 'A', generation: 2, posture: 'reseat-A',
    readings: { p: true, q: true }, minute: 30, source: { device: 'd', key: 'k' },
  });
  const two = evaluateEvidence(direct, STEP_SPECS.two, ctxTwo);
  assert.equal(two.factors.hold.ok, true);
  assert.equal(two.factors.hold.requiredSeconds, 0);
});

test('B 的窗口：换头（20 分）前必须容下 30 秒短读；S 不空则不可行', () => {
  const order = { canStart: 19, due: 35, secondsToComplete: 30 };
  const resources = { newHeadReady: 20 };
  const feasible = bShortReadWindow(order, resources, 19);
  assert.equal(feasible.feasible, true);
  assert.equal(feasible.windowSeconds, 60);
  assert.equal(bShortReadWindow(order, resources, 20).feasible, false);
});

test('过渡夹容量为 1：第二件要等夹位清空，且要赶上交期', () => {
  const c = keeperSlot({ part: 'C', canStart: 18, due: 37, freeAtMinute: 23, transferToKeeperMinutes: 2, nowMinute: 20 });
  assert.deepEqual([c.earliest, c.feasible], [25, true]);
  const missed = keeperSlot({ part: 'C', canStart: 18, due: 24, freeAtMinute: 23, transferToKeeperMinutes: 2, nowMinute: 20 });
  assert.equal(missed.feasible, false);
});

test('姿态核对时刻按排序取下一个可约服务点', () => {
  assert.equal(nextPoseCheck([36, 20, 59], 21), 36);
  assert.equal(nextPoseCheck([20, 36], 60), null);
});
