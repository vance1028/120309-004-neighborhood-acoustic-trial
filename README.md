# 低空试验的居民区声学见证与场次受理

## 现场口径

sound 的 span 是各台本地演练时标，clock 的 offset 给换算范围。look 的 kind 为演示实况或独立背景。windows 为居民区的最低观察需求及合成事件额度；acknowledged 不等于实际开演。deliveries 指居民方实际收到的范围。 独立场是否已占用另有现场 unoccupied/actual 来件。承认某区合成演示计额前须同时确认实际开演和归属；同区背景可独立保留。 acousticSites 的 aliases 为同一站可能见到的场区；重叠采样会共用观察位。approvals 区分场次许可和居民更改观察窗的实答复。

## 本地终端

使用 Node.js 24 及 npm，现场资料为合成数据。启动时输出本地端口 port。每个终端可使用单独的 JSON 资料文件。第二个参数可指定本机端口。

    node tools/local-site.mjs inputs.json
    npm test

GET /observations 按 stream 指定资料中顶层数组，cursor 为已读取条数，size 为页长（1 至 100）。响应包含原 records、下一游标 next 与 complete。游标仅反映传输位置，同一游标重复读取不会推进任何设备动作。

POST /receipt 接收含 id、payload 的 JSON，先把收到的对象输出到终端，再以 HTTP 202 回同 id 的 received。该回执仅证明字节已收到，真实现场与业务进度分别由各端资料给出。

## 本地接入与场次办理

`tools/ingest.mjs` 在现场终端之上做本地接入与办理；演示由资料中的独立设备替身完成，本系统不调度飞行。守护进程启动时从各终端分页拉取全部八类来件，写入只追加的 JSONL 日志，之后可继续拉取、补投与办理。

    node tools/ingest.mjs --journal data/journal.jsonl --port 8091 \
      --terminal http://127.0.0.1:9001 [--terminal http://127.0.0.1:9002]

- 自然键去重：声音按 `unit/boot/id`，时钟按 `unit/boot`，其余按各自 id；旧站重启后同秒编号因 boot 代次不同而不会混淆。场控台恢复通信、终端重读、并发交接重复投递同一事实只记一次，已开演额度不重签。
- 日志只追加，重放同一日志得到同一结论；结论与来件到达顺序无关（乱序、重放、双份投递逐字节一致）。
- 时钟换算：本地 span 加该 boot 代次的 offset 得参考时可能区间；offset 非零时归属只能是候选。旧站无方向、只有能明确区分的时间范围；新站校时后仍偏离也保留证明不足的候选。
- 计额前提：实际开演（look.kind=actual）与观察站归属同时成立才计入该区 `windows.maxEvents`，且区间须确定落在居民观察窗内；同区背景独立保留，背景与演示不二选一，背景高峰不直接扣演示额度。不同街区额度独立。
- 同组 alias 观察位在可能区间相交时互为不可区分峰，两侧都不能确认；独立观察位（alias 组仅一站）不受影响。
- 预约办理：独立观察位且具备 unoccupied 占用与背景证据的场次先继续；共用方向的北区争议同时给出两套可实行安排（保留原窗口推迟新申请，或按独立位改约并以窄窗补采替代未证明覆盖）。
- 居民更正：POST /correction 先在当前生效状态上校验，通过后旧交付作废留痕；运营下一张预约保持排队，居民待完成的窄窗听测约定原样接续。

接口：

| 方法与路径 | 用途 |
| --- | --- |
| GET /healthz | 存活与已入账条数 |
| GET /state | 全量可追溯验收快照（街区报告、声音评估、预约、约定、交付） |
| GET /zones、GET /zones/:zone | 街区验收结论与证据链 |
| GET /bookings | 预约决策与两套现场安排 |
| GET /appointments | 居民待完成的听测约定 |
| POST /ingest | 补投单条来件，body 为 `{stream, record, meta?}`，重复返回 `duplicated:true` |
| POST /pull | 重新从全部终端拉取并幂等入账 |
| POST /correction | 居民窗内更正，body 含 `id、zone、supersedes、observed` |

## 测试

    npm test

纯领域对照（`test/domain.test.mjs`）覆盖两个时钟域、候选与确认归属、背景并存、额度封顶与街区独立、boot 代次复用、动态街区、更正接续、乱序与重放一致性；接入对照（`test/ingest.test.mjs`）启动真实终端与守护进程，覆盖分页拉取、并发交接去重、重启重放、更正与乱序到达。

