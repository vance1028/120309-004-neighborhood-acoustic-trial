import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  reconcile, applyCorrection, resolveInterval, naturalKey, STREAMS,
} from '../lib/domain.mjs';

const filename = fileURLToPath(new URL('../inputs.json', import.meta.url));
const input = JSON.parse(await readFile(filename, 'utf8'));
const toEntries = (data) =>
  STREAMS.flatMap((stream) => (data[stream] ?? []).map((record) => ({ stream, record })));
const baseEntries = toEntries(input);

function shuffle(array, seed = 7) {
  const result = [...array];
  let state = seed;
  const random = () => {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    return state / 2 ** 31;
  };
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

test('两个时钟域按各自 boot 代次的 offset 换算可能区间', () => {
  const oldClock = { unit: 'old', boot: 'a', offset: [-2, 2] };
  assert.deepEqual(resolveInterval(input.sound.find((s) => s.id === 's1'), oldClock),
    { min: 6, max: 15 });
  const zClock = { unit: 'new', boot: 'z', offset: [0, 0] };
  assert.deepEqual(resolveInterval(input.sound.find((s) => s.id === 's3'), zClock),
    { min: 12, max: 16 });
  const xClock = { unit: 'new', boot: 'x', offset: [-1, 1] };
  assert.deepEqual(resolveInterval(input.sound.find((s) => s.id === 's2'), xClock),
    { min: 9, max: 13 });
  assert.equal(resolveInterval(input.sound[0], undefined), null);
});

test('背景与演示并存：旧站样本保留候选归属，背景独立登记且不扣额度', () => {
  const state = reconcile(baseEntries);
  const north = state.zones.find((zone) => zone.zone === 'N');
  assert.equal(north.coverageProven, false);
  assert.equal(north.credits.used, 0);
  assert.deepEqual(north.credits.items.map((item) => item.soundId), []);
  const s1 = state.soundEvaluations.find((item) => item.soundId === 's1');
  assert.equal(s1.status, 'candidate');
  assert.equal(s1.actualId, 'w1');
  assert.deepEqual(s1.overlaidBackgrounds.sort(), ['w2', 'w5']);
  assert.ok(s1.reasons.some((reason) => reason.includes('粗时标')));
  assert.ok(north.backgrounds.find((bg) => bg.lookId === 'w5').arrivedLate,
    '离线后才补述的 w5 必须标为晚到背景');
});

test('新站校时后仍偏离时保留证明不足的候选；居民交付不等于覆盖', () => {
  const state = reconcile(baseEntries);
  const south = state.zones.find((zone) => zone.zone === 'S');
  assert.equal(south.coverageProven, false);
  assert.deepEqual(south.deliveries.active, ['h1']);
  const s2 = state.soundEvaluations.find((item) => item.soundId === 's2');
  assert.equal(s2.status, 'candidate');
  assert.ok(s2.reasons.some((reason) => reason.includes('校时后仍有偏离')));
});

test('同组 alias 观察位的同时峰在两侧都判为不可区分', () => {
  const state = reconcile(baseEntries);
  for (const id of ['s0', 's1', 's2']) {
    const evaluation = state.soundEvaluations.find((item) => item.soundId === id);
    assert.ok(evaluation.reasons.some((reason) => reason.includes('不可区分')),
      `${id} 应保留同时峰不可区分理由`);
  }
});

test('场控开演、居民服务范围、观察站证明三件事分别可查验', () => {
  const state = reconcile(baseEntries);
  const south = state.zones.find((zone) => zone.zone === 'S');
  assert.deepEqual(south.pillars, {
    fieldControl: { actualStarted: true, actualIds: ['w1'] },
    residentService: { activeDeliveries: ['h1'], supersededDeliveries: [] },
    stationProof: { coverageProven: false, confirmedCount: 0, candidateCount: 1 },
  });
  const west = state.zones.find((zone) => zone.zone === 'W');
  assert.equal(west.pillars.fieldControl.actualStarted, false);
  assert.equal(west.pillars.stationProof.coverageProven, false);
});

test('W 区独立观察位具备占用与背景证据，预约 t3 先继续；无演示只留背景', () => {
  const state = reconcile(baseEntries);
  const west = state.zones.find((zone) => zone.zone === 'W');
  assert.equal(west.coverageProven, false);
  assert.deepEqual(west.backgroundOnly, ['s3']);
  assert.deepEqual(west.backgrounds.map((bg) => bg.lookId), ['w3']);
  const t3 = state.bookings.find((item) => item.requestId === 't3');
  assert.equal(t3.decision, 'continue');
  assert.equal(t3.independent, true);
});

test('北区争议给出两条可实行安排：推迟保留联合可比性，或改约+窄窗补采', () => {
  const state = reconcile(baseEntries);
  const [planA, planB] = state.bookingPlans;
  assert.equal(planA.id, 'A');
  assert.deepEqual(
    planA.decisions.filter((d) => d.decision === 'deferred').map((d) => d.requestId).sort(),
    ['t2', 't4']);
  assert.deepEqual(planA.permitActions, [{
    approvalId: 'v2', action: 'deferred', reason: '新申请许可暂缓，避免同组方向混响',
  }]);
  const t4 = planB.decisions.find((d) => d.requestId === 't4');
  assert.equal(t4.decision, 'rebooked');
  assert.deepEqual(t4.rebookTo, { field: 'west', at: 14 });
  const t2 = planB.decisions.find((d) => d.requestId === 't2');
  assert.equal(t2.decision, 'pending-resident-confirmation');
  assert.deepEqual(planB.followUps.map((item) => item.replacesUnprovenCoverageOf), [['S']]);
  assert.deepEqual(state.appointments.map((item) => item.appointmentId), ['v3']);
});

test('同一来件集合改变到达顺序与重放，结论逐字节一致', () => {
  const once = reconcile(baseEntries);
  const shuffled = reconcile(shuffle(baseEntries));
  assert.deepEqual(shuffled, once);
  assert.deepEqual(reconcile([...baseEntries, ...baseEntries]), once);
});

test('场控恢复通信重复上送同一 actual，不产生新事实也不重签额度', () => {
  const duplicated = [...baseEntries, {
    stream: 'look',
    record: { id: 'w1', kind: 'actual', field: 'east', at: 9 },
  }];
  assert.deepEqual(reconcile(duplicated), reconcile(baseEntries));
});

test('缺实际开演时承认不到任何演示计额；许可 acknowledged 不等于开演', () => {
  const noActual = baseEntries.filter((entry) =>
    !(entry.stream === 'look' && entry.record.kind === 'actual'));
  const state = reconcile(noActual);
  assert.ok(state.zones.every((zone) => zone.credits.used === 0));
  assert.ok(state.zones.every((zone) => zone.coverageProven === false));
  const s1 = state.soundEvaluations.find((item) => item.soundId === 's1');
  assert.equal(s1.status, 'background-only');
});

test('时钟确定、方向一致且无同组同时峰的新站样本才能确认并计额', () => {
  const data = structuredClone(input);
  data.clock = data.clock.map((entry) =>
    entry.unit === 'new' && entry.boot === 'x' ? { ...entry, offset: [0, 0] } : entry);
  // 移除旧站两侧样本，消除同组不可区分峰；场控开演落在确定区间内
  data.sound = data.sound.filter((s) => s.unit === 'new');
  data.look = data.look.map((look) =>
    look.id === 'w1' ? { ...look, at: 11 } : look);
  const state = reconcile(toEntries(data));
  const south = state.zones.find((zone) => zone.zone === 'S');
  assert.equal(south.coverageProven, true);
  assert.equal(south.credits.used, 1);
  assert.deepEqual(south.credits.items[0].soundId, 's2');
});

test('一次演示提多个街区时各区额度独立，不共用噪声额度', () => {
  const data = structuredClone(input);
  data.clock = data.clock.map((entry) => ({ ...entry, offset: [0, 0] }));
  data.sound = data.sound.filter((s) => s.unit === 'new');
  data.look = data.look.map((look) =>
    look.id === 'w1' ? { ...look, at: 11 } : look);
  // 为独立观察位 W 补一条方向一致、时间确定的演示样本
  data.sound.push({
    id: 's8', unit: 'new', boot: 'z', zone: 'W', span: [13, 15], energy: 9, bearing: 'west',
  });
  data.look.push({ id: 'w8', kind: 'actual', field: 'west', at: 14 });
  const state = reconcile(toEntries(data));
  const south = state.zones.find((zone) => zone.zone === 'S');
  const west = state.zones.find((zone) => zone.zone === 'W');
  assert.equal(south.credits.limit, 2);
  assert.equal(west.credits.limit, 2);
  // 同一场演示在两个街区各占独立额度：S 的额度与 W 完全不共用，证据链各自独立
  assert.equal(south.credits.used, 1);
  assert.deepEqual(south.credits.items[0].evidence,
    ['clock:new/x', 'look:w1', 'sound:s2']);
  assert.ok(west.credits.items.some((item) => item.soundId === 's8'));
  assert.ok(west.credits.items.every((item) => item.evidence.includes('clock:new/z')));
  // 叠加背景的 s3 仍可计额：背景与演示并非二选一
  const s3 = west.credits.items.find((item) => item.soundId === 's3');
  assert.ok(s3.evidence.includes('look:w3') && s3.evidence.includes('look:w8'));
});

test('旧站重启后同秒编号按 boot 代次区分，背景归属当代次', () => {
  const data = structuredClone(input);
  data.sound.push({
    id: 's0', unit: 'old', boot: 'b', zone: 'N', span: [4, 8], energy: 22,
  });
  data.clock.push({ unit: 'old', boot: 'b', offset: [0, 0] });
  data.acousticSites[0] = { ...data.acousticSites[0], timebase: 'old-b' };
  const state = reconcile(toEntries(data));
  const generations = new Set(state.soundEvaluations
    .filter((item) => item.soundId === 's0')
    .map((item) => item.boot));
  assert.deepEqual([...generations].sort(), ['a', 'b']);
  assert.notEqual(
    naturalKey('sound', data.sound.find((s) => s.boot === 'a' && s.id === 's0')),
    naturalKey('sound', data.sound.find((s) => s.boot === 'b' && s.id === 's0')));
});

test('观察窗 maxEvents 封顶：超出的确认样本列入 quotaExceeded，不占额度', () => {
  const data = structuredClone(input);
  data.windows = data.windows.map((window) =>
    window.zone === 'E' ? window : window);
  data.acousticSites = [{
    zone: 'E', stand: 'east-gate', timebase: 'new-e', aliases: ['east'],
  }];
  data.clock = [{ unit: 'new', boot: 'e', offset: [0, 0] }];
  data.windows = [{ zone: 'E', wanted: [8, 20], maxEvents: 1 }];
  data.sound = [
    { id: 's9', unit: 'new', boot: 'e', zone: 'E', span: [9, 11], energy: 12, bearing: 'east' },
    { id: 's10', unit: 'new', boot: 'e', zone: 'E', span: [12, 14], energy: 11, bearing: 'east' },
  ];
  data.look = [
    { id: 'w9', kind: 'actual', field: 'east', at: 10 },
    { id: 'w10', kind: 'actual', field: 'east', at: 13 },
  ];
  data.deliveries = [];
  data.requests = [];
  data.approvals = [];
  const state = reconcile(toEntries(data));
  const east = state.zones.find((zone) => zone.zone === 'E');
  assert.equal(east.credits.used, 1);
  assert.deepEqual(east.credits.items.map((item) => item.soundId), ['s9']);
  assert.deepEqual(east.quotaExceeded, ['s10']);
  assert.equal(east.coverageProven, true);
});

test('动态增加新街区：新观察窗、站点与资料自动出现在验收中', () => {
  const data = structuredClone(input);
  data.acousticSites.push({
    zone: 'E', stand: 'east-gate', timebase: 'new-e', aliases: ['east'],
  });
  data.clock.push({ unit: 'new', boot: 'e', offset: [0, 0] });
  data.windows.push({ zone: 'E', wanted: [8, 20], maxEvents: 1 });
  data.sound.push({
    id: 's9', unit: 'new', boot: 'e', zone: 'E', span: [9, 11], energy: 12, bearing: 'east',
  });
  data.look.push({ id: 'w9', kind: 'actual', field: 'east', at: 10 });
  const state = reconcile(toEntries(data));
  const east = state.zones.find((zone) => zone.zone === 'E');
  assert.ok(east);
  assert.equal(east.coverageProven, true);
  assert.equal(east.credits.used, 1);
});

test('居民窗内更正交付：旧交付作废留痕，预约与待办听测正确接续', () => {
  const state = reconcile(baseEntries);
  const correction = {
    id: 'h2', zone: 'S', supersedes: 'h1', observed: ['s2'],
  };
  const handoff = applyCorrection(state, correction);
  assert.equal(handoff.supersededDelivery, 'h1');
  assert.deepEqual(handoff.handoff.pendingAppointments, ['v3']);
  assert.deepEqual(handoff.handoff.nextRequests.sort(), ['t2', 't3', 't4']);
  const corrected = reconcile([...baseEntries, {
    stream: 'deliveries',
    record: { id: 'h2', zone: 'S', kind: 'corrected', observed: ['s2'], supersedes: 'h1' },
  }]);
  const south = corrected.zones.find((zone) => zone.zone === 'S');
  assert.deepEqual(south.deliveries.active, ['h2']);
  assert.deepEqual(south.deliveries.superseded, ['h1']);
  assert.deepEqual(corrected.appointments.map((item) => item.appointmentId), ['v3']);
});

test('不能更正一条已经失效或不存在的交付', () => {
  const state = reconcile(baseEntries);
  assert.throws(() => applyCorrection(state, {
    id: 'h9', zone: 'S', supersedes: 'missing',
  }), /只能更正当前生效/);
});
