# 联合村播临时换货时的成交承诺

## 本地资料服务

资料使用模拟编号、组织和时点，供合作方在本机联调。它们记录各方分别报告的事实。准备 Node.js 22.23.4 与 npm 后，可直接运行：

```sh
npm ci --offline
npm test
npm run sources
```

默认在本机 8040 端口读取演练资料，环境变量 `PORT` 可更改监听端口。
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
