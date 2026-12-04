// 本地接入与场次办理守护进程：
//   node tools/ingest.mjs --journal data/journal.jsonl --port 8091 \
//     --terminal http://127.0.0.1:9001 [--terminal http://127.0.0.1:9002]
//
// 启动时从各现场终端分页拉取全部来件并写入只追加日志；之后可通过本地接口
// 继续接入、重拉、办理更正，并读取可追溯的街区验收结论。演示由独立设备替身完成，
// 本进程不调度任何飞行。
import { createServer } from 'node:http';
import { Journal } from '../lib/journal.mjs';
import { pullAll, postReceipt } from '../lib/pull.mjs';
import { applyCorrection, STREAMS } from '../lib/domain.mjs';

function parseArgs(argv) {
  const args = { terminals: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--journal') args.journal = argv[++i];
    else if (token === '--port') args.port = Number(argv[++i]);
    else if (token === '--terminal') args.terminals.push(argv[++i]);
    else throw new Error(`未知参数 ${token}`);
  }
  if (!args.journal || !Number.isInteger(args.port) || args.port < 0 || args.port > 65535) {
    throw new Error('需要 --journal 路径与有效 --port');
  }
  return args;
}

async function readBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) throw new Error('报文过长');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const journal = new Journal(args.journal);
  await journal.load();

  async function pullTerminals() {
    const batches = await Promise.all(args.terminals.map(async (root) => {
      const items = await pullAll(root);
      const outcomes = [];
      for (const { stream, record } of items) {
        outcomes.push(await journal.ingest(stream, record, { source: root }));
      }
      await postReceipt(root, `handoff-${Date.now()}`, {
        type: 'batch-handoff', items: items.length,
      }).catch(() => null);
      return { root, items: items.length, outcomes };
    }));
    return batches.map((batch) => ({
      terminal: batch.root,
      pulled: batch.items,
      newRecords: batch.outcomes.filter((outcome) => !outcome.duplicated).length,
      duplicates: batch.outcomes.filter((outcome) => outcome.duplicated).length,
    }));
  }

  const initial = await pullTerminals();
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const reply = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
        .end(JSON.stringify(body));
    };
    const route = `${request.method} ${url.pathname}`;

    if (route === 'GET /healthz') {
      reply(200, { ok: true, entries: journal.entries.length });
      return;
    }
    if (route === 'GET /state') {
      reply(200, journal.reconcileNow());
      return;
    }
    if (route === 'GET /zones') {
      const state = journal.reconcileNow();
      reply(200, state.zones);
      return;
    }
    if (route.startsWith('GET /zones/')) {
      const zone = decodeURIComponent(url.pathname.slice('/zones/'.length));
      const state = journal.reconcileNow();
      const report = state.zones.find((item) => item.zone === zone);
      reply(report ? 200 : 404, report ?? { error: `未知街区 ${zone}` });
      return;
    }
    if (route === 'GET /bookings') {
      const state = journal.reconcileNow();
      reply(200, { decisions: state.bookings, plans: state.bookingPlans });
      return;
    }
    if (route === 'GET /appointments') {
      reply(200, journal.reconcileNow().appointments);
      return;
    }
    if (route === 'POST /ingest') {
      readBody(request).then(async (body) => {
        if (!body || typeof body !== 'object' || !STREAMS.includes(body.stream) ||
            !body.record || typeof body.record !== 'object') {
          reply(400, { error: '需要合法 stream 与 record' });
          return;
        }
        const result = await journal.ingest(body.stream, body.record, body.meta ?? {
          source: 'local-post',
        });
        reply(202, result);
      }).catch((error) => reply(400, { error: error.message }));
      return;
    }
    if (route === 'POST /pull') {
      pullTerminals()
        .then((summary) => reply(202, { terminals: summary }))
        .catch((error) => reply(502, { error: error.message }));
      return;
    }
    if (route === 'POST /correction') {
      readBody(request).then(async (body) => {
        const record = {
          id: body.id,
          zone: body.zone,
          kind: 'corrected',
          observed: body.observed ?? [],
          supersedes: body.supersedes,
        };
        if (!record.id || !record.zone || !record.supersedes) {
          reply(400, { error: '更正需要 id、zone 与 supersedes' });
          return;
        }
        try {
          // 先在当前生效状态上校验，通过后才写入，避免作废后再校验而自相矛盾。
          const handoff = applyCorrection(journal.reconcileNow(), record);
          await journal.ingest('deliveries', record, { source: 'resident-correction' });
          reply(202, handoff);
        } catch (error) {
          reply(400, { error: error.message });
        }
      }).catch((error) => reply(400, { error: error.message }));
      return;
    }
    reply(404, { error: '无此地址' });
  });

  await new Promise((resolve) => server.listen(args.port, '127.0.0.1', resolve));
  console.log(JSON.stringify({
    port: server.address().port,
    journal: args.journal,
    initialPull: initial,
    entries: journal.entries.length,
  }));
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
