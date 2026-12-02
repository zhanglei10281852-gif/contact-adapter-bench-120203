// 工序规则内核：证据可用性由四个因子决定——接头代次、工件姿态、探头覆盖、实测保持时间。
// 本模块是纯函数，不碰文件与网络，便于单测。

export class RuleError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'RuleError';
    this.code = code;
    this.details = details;
  }
}

// 工序规格：
// - one：单步工序，旧 OR 头在已知姿态下的单点证据即可，允许短时保持（B 的 30 秒短读）。
// - two：双点工序，必须同一直读代次、同一姿态下逐点成立，禁止拿两段 OR 亮灯拼凑。
// - hold：只能在可逆过渡夹内完成。
export const STEP_SPECS = {
  one: { points: 1, directOnly: false, samePosture: true, minHoldSeconds: 30 },
  two: { points: 2, directOnly: true, samePosture: true, sameGeneration: true, minHoldSeconds: 0 },
  hold: { keeperOnly: true },
};

export const MINUTE = 60; // 样例时钟单位为分钟，保持时间统一换算成秒

// ---- 证据构造 -------------------------------------------------------------

// 旧触点台的 eitherLit 报告：只能证明 p/q 中至少一点亮过，无法指认具体哪一点。
// 两次、多次同样的亮灯都不会扩大覆盖。
export function orEvidence({ part, station, generation, posture, minute, source, lit = true, late = false }) {
  return {
    id: source ? `${source.device}:${source.key}` : `plan:or:${station}:${minute}`,
    kind: 'or',
    part: part ?? null,
    station,
    generation,
    posture,
    coverage: {}, // 没有任何一个探头被逐点确认
    anyLit: lit,
    holdSeconds: 0, // OR 台不提供实测保持时间
    minute,
    source: source ?? { device: 'plan', key: `or-${station}-${minute}` },
    late,
  };
}

// 工序牌沿用的已知姿态单点证据，例如 control.singlePointWitness = [A,1,upright,p,15]。
// 末位是样例时钟（分钟）的实测保持时长，换算成秒。
export function singlePointWitness([part, generation, posture, point, holdMinutes], source = {}) {
  return {
    id: source.id ?? `plan:witness:${part}:${point}`,
    kind: 'or', // 仍是旧代单点，不是直读双点
    part,
    station: source.station ?? null,
    generation,
    posture,
    coverage: { [point]: true },
    anyLit: true,
    holdSeconds: holdMinutes * MINUTE,
    minute: source.minute ?? null,
    source: source.device ? source : { device: 'plan', key: `witness-${part}-${point}` },
    late: false,
  };
}

// 新转接头的 directRead：每个探头逐点给出 true/false。
export function directEvidence({ part, station, generation, posture, readings, minute, source, holdSeconds = 0 }) {
  const coverage = {};
  for (const [point, ok] of Object.entries(readings)) if (ok === true) coverage[point] = true;
  return {
    id: source ? `${source.device}:${source.key}` : `plan:direct:${part}:${minute}`,
    kind: 'direct',
    part,
    station,
    generation,
    posture,
    coverage,
    anyLit: Object.keys(coverage).length > 0,
    holdSeconds,
    minute,
    source,
    late: false,
  };
}

// ---- 四因子评估 -----------------------------------------------------------

// 返回 { usable, factors, reasons }，reasons 给出每个不成立的因子码，便于接班端补证。
export function evaluateEvidence(ev, spec, ctx = {}) {
  const reasons = [];
  const factors = {};

  // 因子一：接头代次。迟到的旧代报告（换头后才送到）不得支持任何新决定；
  // 只有工序牌已绑定的旧承诺证据可继续支持它原来的那一道单步。
  const bound = Array.isArray(ctx.boundIds) && ctx.boundIds.includes(ev.id);
  if (ev.late && !bound) {
    factors.generation = { ok: false, detail: 'late-old-generation' };
    reasons.push('generation:late');
  } else if (spec.sameGeneration && ctx.generation != null && ev.generation !== ctx.generation) {
    factors.generation = { ok: false, expected: ctx.generation, actual: ev.generation };
    reasons.push('generation:mismatch');
  } else if (spec.directOnly && ev.kind !== 'direct') {
    factors.generation = { ok: false, detail: 'direct-only-requires-new-adapter' };
    reasons.push('generation:not-direct');
  } else {
    factors.generation = { ok: true, generation: ev.generation };
  }

  // 因子二：工件姿态。对不上允许姿态时，结论是需要重领试读，而不是沿用旧证。
  const allowed = ctx.allowedPostures ?? (ctx.posture ? [ctx.posture] : []);
  const postureOk = allowed.length === 0 || allowed.includes(ev.posture);
  factors.posture = { ok: postureOk, actual: ev.posture, allowed };
  if (!postureOk) reasons.push('posture:mismatch');

  // 因子三：探头覆盖。OR 证据永远无法确认两个点；直读证据按逐点读数统计。
  const confirmed = Object.keys(ev.coverage).length;
  let coverageOk;
  if (spec.keeperOnly) {
    coverageOk = true; // hold 工序不靠探头，靠过渡夹实收
  } else if (spec.points >= 2) {
    // 双点必须在同一条直读证据里逐点成立，禁止跨记录拼凑
    coverageOk = ev.kind === 'direct' &&
      (ctx.requiredPoints ?? ['p', 'q']).every(point => ev.coverage[point] === true);
  } else {
    // 单步：逐点指认过，或 OR 台至少看到一点亮，均可支持相容单步
    coverageOk = confirmed >= 1 || ev.anyLit === true;
  }
  factors.coverage = { ok: coverageOk, kind: ev.kind, confirmed: Object.keys(ev.coverage), anyLit: ev.anyLit };
  if (!coverageOk) reasons.push('coverage:insufficient');

  // 因子四：实测保持时间。
  // - 不设门槛的工序：not-required，通过；
  // - 证据没有实测保持（OR 亮灯）：unsupported，中性，不冒充合格也不误杀；
  // - 带实测保持的显式短读（B 的 30 秒）：按门槛比较，不够才失败。
  let holdOk;
  let holdDetail;
  if (spec.minHoldSeconds === 0) {
    holdOk = true;
    holdDetail = 'not-required';
  } else if (ev.holdSeconds == null || ev.holdSeconds === 0) {
    holdOk = true;
    holdDetail = 'unsupported';
  } else {
    holdOk = ev.holdSeconds >= spec.minHoldSeconds;
    holdDetail = 'measured';
  }
  factors.hold = {
    ok: holdOk, detail: holdDetail,
    actualSeconds: ev.holdSeconds, requiredSeconds: spec.minHoldSeconds,
  };
  if (!holdOk) reasons.push('hold:too-short');

  return { usable: reasons.length === 0, factors, reasons, evidenceId: ev.id };
}

// 双点凭证：只接受同一条直读记录在同一姿态、同一代次下覆盖全部探头。
// 旧单点证据与新姿态试读必须分开，旧证不得给新姿态出双点凭证。
export function dualCredential(evidenceList, ctx) {
  const spec = STEP_SPECS.two;
  const candidates = evidenceList
    .filter(ev => ev.part === ctx.part && ev.kind === 'direct')
    .map(ev => evaluateEvidence(ev, spec, { ...ctx, boundIds: ctx.boundIds ?? [] }));
  const winner = candidates.find(result => result.usable);
  if (!winner) {
    throw new RuleError('two-credential-refused', '没有同代次同姿态的逐点双点直读，旧单点证据不得用于双点凭证', {
      candidates: candidates.map(c => ({ evidenceId: c.evidenceId, reasons: c.reasons })),
    });
  }
  return winner;
}

// ---- 排程窗口 -------------------------------------------------------------

// B：只能在原台 S、用旧头完成一次 30 秒短读，且必须在新接头到位之前。
export function bShortReadWindow(order, resources, sFreeAtMinute) {
  const deadline = resources.newHeadReady; // 20
  const windowSeconds = Math.max(0, deadline - order.canStart) * MINUTE;
  return {
    part: 'B',
    station: 'S',
    canStart: order.canStart,
    deadline,
    windowSeconds,
    requiredSeconds: order.secondsToComplete,
    stationFreeAt: sFreeAtMinute,
    feasible: sFreeAtMinute <= order.canStart && windowSeconds >= order.secondsToComplete,
  };
}

// 过渡夹容量为 1：后续模件最早进入时刻 = 夹位清空时刻；还要赶上交期。
export function keeperSlot({ part, canStart, due, freeAtMinute, transferToKeeperMinutes, nowMinute }) {
  const earliest = Math.max(canStart, freeAtMinute) + transferToKeeperMinutes;
  return { part, earliest, due, feasible: earliest <= due && nowMinute <= due };
}

// 姿态核对服务时刻（资料中可能乱序，先排序再查下一个可约时刻）。
export function nextPoseCheck(availableMinutes, nowMinute) {
  const sorted = [...availableMinutes].sort((a, b) => a - b);
  return sorted.find(minute => minute >= nowMinute) ?? null;
}
