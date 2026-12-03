# 低空试验的居民区声学见证与场次受理

## 现场口径

sound 的 span 是各台本地演练时标，clock 的 offset 给换算范围。look 的 kind 为演示实况或独立背景。windows 为居民区的最低观察需求及合成事件额度；acknowledged 不等于实际开演。deliveries 指居民方实际收到的范围。 独立场是否已占用另有现场 unoccupied/actual 来件。承认某区合成演示计额前须同时确认实际开演和归属；同区背景可独立保留。 acousticSites 的 aliases 为同一站可能见到的场区；重叠采样会共用观察位。approvals 区分场次许可和居民更改观察窗的实答复。

## 本地终端

使用 Node.js 24 及 npm，现场资料为合成数据。启动时输出本地端口 port。每个终端可使用单独的 JSON 资料文件。第二个参数可指定本机端口。

    node tools/local-site.mjs inputs.json
    npm test

GET /observations 按 stream 指定资料中顶层数组，cursor 为已读取条数，size 为页长（1 至 100）。响应包含原 records、下一游标 next 与 complete。游标仅反映传输位置，同一游标重复读取不会推进任何设备动作。

POST /receipt 接收含 id、payload 的 JSON，先把收到的对象输出到终端，再以 HTTP 202 回同 id 的 received。该回执仅证明字节已收到，真实现场与业务进度分别由各端资料给出。
