# 联合村播临时换货时的成交承诺

## 本地资料服务

资料使用模拟编号、组织和时点，供合作方在本机联调。它们记录各方分别报告的事实。准备 Node.js 22.23.4 与 npm 后，可直接运行：

```sh
npm ci --offline
npm test
npm run sources      # 原始演练资料，默认 8040
npm start            # 货盘承诺服务，默认 8050
```

`npm run sources` 默认在本机 8040 端口读取演练资料，环境变量 `PORT` 可更改监听端口。
`npm start` 在 8050 端口提供下面的承诺服务（`PORT`、`HOST` 可改）。
`GET /feeds` 返回资料名称清单，`GET /feeds/资料名` 返回对应原始记录的 JSON 数组。所有资料也可直接从 `samples` 读取。
测试检查资料与读取接口、来源记录之间的关联和原始记录内容。

## 资料约定

items 的 evidence_ids 与 listing_offers 的 parcels 都按逗号隔开的稳定标识列出。policy 的 channel_code 表示平台契约，by_version 有广告版本，by_slot 用平台上架号和实际下单时间。cover_from 和 cover_to 给出声明覆盖的发货日期段。quota 为各渠道在指定货批可承诺的单位数，transfer_after 表示可以开始核对是否调剂的业务时间。supplier_facts 的 shipped 是已由指定供方发出的包，package_ref 是渠道认可的发货编号。transfer_policy 写明同一货批调剂是否需要供方确认。
原始资料的空值以 JSON null 表示，编号按各表的来源解释。除另有说明外，带时区的时间戳按实际时点比较。

- `evidence` 包含 `id`、`supplier`、`origin`、`weight_g`、`cover_from`、`cover_to`、`category`。
- `items` 包含 `id`、`supplier`、`origin`、`weight_g`、`capacity`、`evidence_ids`、`category`。
- `policy` 包含 `id`、`channel_code`、`kind`。
- `quotas` 包含 `id`、`item`、`channel_code`、`quota`、`transfer_after`。
- `listing_offers` 包含 `id`、`channel_code`、`listing`、`revision`、`parcels`、`from`、`to`、`dispatch_on`、`stated_origin`、`stated_weight_g`、`stated_category`、`tea_statement`、`publication`。
- `order_callbacks` 包含 `id`、`channel_code`、`listing`、`revision`、`order_ref`、`kind`、`units`、`occurred_at`、`received_at`。
- `supplier_facts` 包含 `id`、`order_ref`、`item`、`units`、`package_ref`、`event`、`occurred_at`。
- `transfer_policy` 包含 `id`、`item`、`requires_confirmation`。

listing_offers 的 dispatch_on 为约定首批发送日期。stated_origin、stated_weight_g 和 stated_category 是主商品的口播声明，组合末项为茶包，其口播声明见 tea_statement。publication 记录渠道已公布的版本和选品员还在准备的草稿。

`buyer_replies` 买家通过渠道对替代承诺的原始答复。source_order 为原订单，offer 对应新展示版本，不改变已发货包件事实。
- `buyer_replies` 包含 `id`、`source_order`、`offer`、`reply`、`received_at`。

## 承诺服务

`sources/offer-service.mjs` 把上面这些事实推导成可执行的承诺判定，`sources/app.mjs` 只做 HTTP 映射。

### 判定规则

- **一版货盘能否讲**：品类、产地、净重、发货日期段任一项跨到不适用批号，或材料与批号不符、缺失，或草稿未发布，整版 `unavailable`，不沿用旧声明；只有提醒项时为 `paused`；全部成立才 `available`（`speakable`）。
- **生效承诺的识别**：`by_version` 渠道先看回调里的广告版本；`by_slot` 渠道只看 `occurred_at` 落在哪次操作窗口。操作窗口 = 下一版开始与本版 `to` 中较早者，所以旧上架号取消后，空档里的补传订单不会顺延成正播组合。
- **说不清就暂挂**：回调缺少可定位的版本/时间时，订单为 `pending`，保留所有可能货盘的可能用货量，`actions` 要求向平台确认，绝不择一发货。
- **订单状态**：`pending`（承诺待平台证据）/ `awaiting_confirmation`（承诺已定但需供方确认、买家同意替代、或买家拒绝）/ `confirmed`（可交仓库）/ `shipped`（供方已发，保留真实货盘与供货范围）/ `action_required`（退款不明、替代货声明不成立、余量不足、承诺冲突）/ `cancelled`（退款已回执）。
- **逐件核算**：组合订单只发出其中一项时，已发项记 `shipped`，其余项仍按原承诺保留占用。
- **退款不明**：`action_required` 且保留可能用量；同一件货不得再配给订单。
- **渠道份额**：`as_of` 早于 `transfer_after` 时 `transferable=0`；`transfer_policy.requires_confirmation` 为真时，到点后也只能列为待供方确认（`transfer_pending_confirmation`），不算可调剂。

### 接口

| 方法与路径 | 用途 |
| --- | --- |
| `GET /offers`、`GET /offers/:id` | 每一版货盘的陈述、阻塞项与停用原因 |
| `GET /orders`、`GET /orders/:orderRef` | 订单判定、包裹归属、下一步动作 |
| `POST /promises/resolve` | 客服按 `channel_code`、`listing` 加 `revision` 或 `occurred_at` 定位承诺；证据不足返回 `resolved:false` |
| `GET /operations?as_of=` | 运营：跨渠道组合的真实余量、补偿清单、退款/接续方 |
| `GET /views/host?listing=` | 主播：只含可讲承诺与暂不启用原因 |
| `GET /views/warehouse?package=` | 仓库：只含可办理的发货，已发项不再列入待发 |
| `GET /items/:item?as_of=` | 单批号占用分桶与各渠道份额、调剂状态 |
| `GET /snapshot`、`GET /health` | 索引摘要与健康检查 |

资料结构错误在启动时以 `SCHEMA` 抛出；未知订单/批号返回 404，方法和请求体错误返回 405/400。
