// 从现场终端（tools/local-site.mjs 兼容接口）分页拉取八类来件。
// 游标只反映传输位置，重复读取不推进任何设备动作，因此拉取可安全重放。
import { STREAMS } from './domain.mjs';

export async function pullAll(root, { size = 100, streams = STREAMS, timeoutMs = 5000 } = {}) {
  const collected = [];
  for (const stream of streams) {
    let cursor = 0;
    for (;;) {
      const url = new URL(root + '/observations');
      url.searchParams.set('stream', stream);
      url.searchParams.set('cursor', String(cursor));
      url.searchParams.set('size', String(size));
      const response = await fetch(url, {
        headers: { connection: 'close' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        throw new Error(`拉取 ${stream} 失败：HTTP ${response.status}`);
      }
      const page = await response.json();
      for (const record of page.records) {
        collected.push({ stream, record });
      }
      cursor = page.next;
      if (page.complete) break;
    }
  }
  return collected;
}

// 回执只证明字节到达；业务进度仍以日志重放为准。
export async function postReceipt(root, id, payload, { timeoutMs = 5000 } = {}) {
  const response = await fetch(root + '/receipt', {
    method: 'POST',
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify({ id, payload }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`回执失败：HTTP ${response.status}`);
  return response.json();
}
