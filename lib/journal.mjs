// 交接日志：只追加的 JSONL。每个条目按 (stream, 自然键) 去重，
// 场控台恢复通信、终端重读、并发交接重复投递同一条事实都不会重签额度。
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { naturalKey, reconcile, STREAMS } from './domain.mjs';

export class Journal {
  constructor(path) {
    this.path = path;
    this.chain = Promise.resolve();
    this.entries = [];
    this.seen = new Set();
    this.duplicates = [];
  }

  async load() {
    await mkdir(dirname(this.path), { recursive: true });
    let raw = '';
    try {
      raw = await readFile(this.path, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line);
      const key = naturalKey(entry.stream, entry.record);
      if (!this.seen.has(key)) {
        this.seen.add(key);
        this.entries.push({ stream: entry.stream, record: entry.record, seq: entry.seq });
      } else {
        this.duplicates.push(key);
      }
    }
  }

  // 串行化写入；返回每条来件是新建还是重复，便于交接对账。
  async ingest(stream, record, meta = {}) {
    if (!STREAMS.includes(stream)) throw new Error(`未知来件流 ${stream}`);
    return this.#synchronize(async () => {
      const key = naturalKey(stream, record);
      if (this.seen.has(key)) {
        this.duplicates.push(key);
        return { key, duplicated: true };
      }
      const seq = this.entries.length;
      await appendFile(this.path, JSON.stringify({
        seq, stream, key, record, meta, at: new Date().toISOString(),
      }) + '\n');
      this.seen.add(key);
      this.entries.push({ stream, record, seq });
      return { key, duplicated: false, seq };
    });
  }

  reconcileNow() {
    return reconcile(this.entries);
  }

  #synchronize(task) {
    const run = this.chain.then(task, task);
    this.chain = run.catch(() => {});
    return run;
  }
}
