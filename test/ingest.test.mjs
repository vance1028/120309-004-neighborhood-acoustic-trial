import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const terminalProgram = fileURLToPath(new URL('../tools/local-site.mjs', import.meta.url));
const ingestProgram = fileURLToPath(new URL('../tools/ingest.mjs', import.meta.url));
const sourceFile = fileURLToPath(new URL('../inputs.json', import.meta.url));

async function start(program, args) {
  const child = spawn(process.execPath, [program, ...args], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  const first = await Promise.race([
    once(lines, 'line'),
    exit.then(() => { throw new Error('子进程提前退出'); }),
  ]);
  return { child, exit, port: JSON.parse(first[0]).port };
}

async function getJson(url, options) {
  const response = await fetch(url, options);
  return { status: response.status, body: await response.json() };
}

async function postJson(url, body) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

test('接入守护：分页拉取、并发交接幂等、重放一致与更正接续', { timeout: 15000 }, async (t) => {
  const workdir = await mkdtemp(join(tmpdir(), 'acoustic-'));
  t.after(() => rm(workdir, { recursive: true, force: true }));
  const source = JSON.parse(await readFile(sourceFile, 'utf8'));

  // 第二个终端只放新增街区 E 的合成来件，验证多终端合并与动态增加街区。
  const second = structuredClone(source);
  for (const stream of Object.keys(second)) second[stream] = [];
  second.acousticSites = [{
    zone: 'E', stand: 'east-gate', timebase: 'new-e', aliases: ['east'],
  }];
  second.clock = [{ unit: 'new', boot: 'e', offset: [0, 0] }];
  second.windows = [{ zone: 'E', wanted: [8, 20], maxEvents: 1 }];
  second.sound = [{
    id: 's9', unit: 'new', boot: 'e', zone: 'E', span: [9, 11], energy: 12, bearing: 'east',
  }];
  second.look = [{ id: 'w9', kind: 'actual', field: 'east', at: 10 }];
  const fileA = join(workdir, 'a.json');
  const fileB = join(workdir, 'b.json');
  await writeFile(fileA, JSON.stringify(source));
  await writeFile(fileB, JSON.stringify(second));

  const terminalA = await start(terminalProgram, [fileA, '0']);
  const terminalB = await start(terminalProgram, [fileB, '0']);
  const journalPath = join(workdir, 'journal.jsonl');
  const daemon = await start(ingestProgram, [
    '--journal', journalPath, '--port', '0',
    '--terminal', `http://127.0.0.1:${terminalA.port}`,
    '--terminal', `http://127.0.0.1:${terminalB.port}`,
  ]);
  t.after(async () => {
    for (const child of [daemon, terminalA, terminalB]) {
      child.child.kill();
      await child.exit.catch(() => {});
    }
  });
  const root = `http://127.0.0.1:${daemon.port}`;

  const health = await getJson(root + '/healthz');
  assert.equal(health.status, 200);
  const initialState = await getJson(root + '/state');
  assert.equal(initialState.status, 200);
  const zones = initialState.body.zones.map((zone) => zone.zone);
  assert.deepEqual(zones, ['E', 'N', 'S', 'W']);
  const east = initialState.body.zones.find((zone) => zone.zone === 'E');
  assert.equal(east.coverageProven, true);
  assert.equal(east.credits.used, 1);

  // 并发交接：同一时间从两个连接重复拉取并接入，自然键去重不得重签。
  const pulls = await Promise.all([
    postJson(root + '/pull', {}),
    postJson(root + '/pull', {}),
  ]);
  assert.ok(pulls.every((result) => result.status === 202));
  const stateAfterPull = await getJson(root + '/state');
  assert.deepEqual(stateAfterPull.body, initialState.body);
  const healthAfter = await getJson(root + '/healthz');
  assert.equal(healthAfter.body.entries, health.body.entries);

  // 直接补投重复 actual：场控台恢复通信语义，返回 duplicated 且状态不变。
  const duplicate = await postJson(root + '/ingest', {
    stream: 'look',
    record: { id: 'w1', kind: 'actual', field: 'east', at: 9 },
  });
  assert.equal(duplicate.status, 202);
  assert.equal(duplicate.body.duplicated, true);
  assert.deepEqual((await getJson(root + '/state')).body, initialState.body);

  // 预约办理同时给出两套现场安排，独立位 t3 先继续。
  const bookings = await getJson(root + '/bookings');
  assert.equal(bookings.body.decisions.find((item) => item.requestId === 't3').decision,
    'continue');
  assert.equal(bookings.body.plans.length, 2);

  // 居民窗内更正 h1：旧交付作废留痕，下一张预约与 v3 听测约定接续。
  const correction = await postJson(root + '/correction', {
    id: 'h2', zone: 'S', supersedes: 'h1', observed: ['s2'],
  });
  assert.equal(correction.status, 202);
  assert.deepEqual(correction.body.handoff.pendingAppointments, ['v3']);
  assert.deepEqual(correction.body.handoff.nextRequests.sort(), ['t2', 't3', 't4']);
  const south = (await getJson(root + '/zones/S')).body;
  assert.deepEqual(south.deliveries.active, ['h2']);
  assert.deepEqual(south.deliveries.superseded, ['h1']);
  assert.deepEqual((await getJson(root + '/appointments')).body
    .map((item) => item.appointmentId), ['v3']);

  // 重启守护进程重放日志：结论必须与重启前一致，日志只追加。
  const expected = (await getJson(root + '/state')).body;
  daemon.child.kill();
  await daemon.exit.catch(() => {});
  const restarted = await start(ingestProgram, [
    '--journal', journalPath, '--port', '0',
    '--terminal', `http://127.0.0.1:${terminalA.port}`,
    '--terminal', `http://127.0.0.1:${terminalB.port}`,
  ]);
  t.after(async () => {
    restarted.child.kill();
    await restarted.exit.catch(() => {});
  });
  const replayed = await getJson(`http://127.0.0.1:${restarted.port}/state`);
  assert.deepEqual(replayed.body, expected);
});

test('乱序到达不改变结论：先背景后演示与先演示后背景逐字节一致', { timeout: 10000 }, async (t) => {
  const workdir = await mkdtemp(join(tmpdir(), 'acoustic-order-'));
  t.after(() => rm(workdir, { recursive: true, force: true }));
  const source = JSON.parse(await readFile(sourceFile, 'utf8'));
  const reversed = structuredClone(source);
  for (const stream of Object.keys(reversed)) {
    reversed[stream] = [...reversed[stream]].reverse();
  }
  const fileNormal = join(workdir, 'normal.json');
  const fileReversed = join(workdir, 'reversed.json');
  await writeFile(fileNormal, JSON.stringify(source));
  await writeFile(fileReversed, JSON.stringify(reversed));

  const terminalNormal = await start(terminalProgram, [fileNormal, '0']);
  const terminalReversed = await start(terminalProgram, [fileReversed, '0']);
  const daemonA = await start(ingestProgram, [
    '--journal', join(workdir, 'a.jsonl'), '--port', '0',
    '--terminal', `http://127.0.0.1:${terminalNormal.port}`,
  ]);
  const daemonB = await start(ingestProgram, [
    '--journal', join(workdir, 'b.jsonl'), '--port', '0',
    '--terminal', `http://127.0.0.1:${terminalReversed.port}`,
  ]);
  t.after(async () => {
    for (const handle of [daemonA, daemonB, terminalNormal, terminalReversed]) {
      handle.child.kill();
      await handle.exit.catch(() => {});
    }
  });

  const stateA = (await getJson(`http://127.0.0.1:${daemonA.port}/state`)).body;
  const stateB = (await getJson(`http://127.0.0.1:${daemonB.port}/state`)).body;
  assert.deepEqual(stateB, stateA);
});
