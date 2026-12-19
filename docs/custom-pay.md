# custom 收款协议（自建收款接口）

当 Stripe / PayPal 都不适用时（比如 Anyway Payments、国内聚合支付），自己搭一个小服务，把第三方的收款翻译成本引擎的 `custom` 协议即可。

## 1. 站点设置

`update_site` 的 `settings.custom_pay`：

```json
{
  "endpoint": "https://pay.example.com",
  "api_key": "从引擎发给你的接口密钥（放在请求头 X-Api-Key）",
  "webhook_secret": "回调签名密钥（Standard Webhooks 签名）"
}
```

同时 `settings.payments` 里加 `"custom"`：

```json
{ "payments": ["custom"] }
```

## 2. 引擎 → 你的接口（创建付款）

`POST {endpoint}/checkout`

```json
{
  "order_id": "ord_xxx",
  "site_id": "site_xxx",
  "site_domain": "example.com",
  "kind": "pack",            // pack(积分包) | plan(订阅)
  "key": "p100",             // 积分包/套餐 key
  "member_id": "mem_x",      // 可空（不登录购买时为访客账号）
  "email": "buyer@example.com",
  "amount_cents": 999,
  "currency": "usd",
  "return_url": "https://example.com/_gf/pay/return?order_id=ord_xxx"
}
```

请求头：`X-Api-Key: <api_key>`、`Idempotency-Key: <order_id>`（同单重试必须幂等）。

返回 `{ "checkout_url": "https://…" }`，引擎把访客 302 过去；访客付完后会在你的 `return_url` 回来。

## 3. 你的接口 → 引擎（付款 / 退款 / 拒付回调）

`POST https://<站点域名>/_gf/pay/custom/webhook`

请求头（Standard Webhooks 风格）：

```
Content-Type: application/json
webhook-id: <事件唯一 id（幂等键）>
webhook-timestamp: <unix 秒>
webhook-signature: v1,base64(hmac_sha256(secret, "${webhook-id}.${webhook-timestamp}.${rawBody}"))
```

事件体：

```json
{ "type": "payment.succeeded", "data": { "order_id": "ord_xxx", "provider_order_id": "your_tx_id", "amount_cents": 999 } }
```

支持事件：`payment.succeeded`、`payment.refunded`、`payment.chargeback`、`subscription.renewed`。

引擎处理是幂等的：同一 `webhook-id` / 同一 `provider_order_id` 重复回调只加一次积分；退款按退款金额比例收回积分；全额退款结束订阅；测试单（`test: true`）不计收入。

## 4. 适配表示例（Anyway Payments）

| Anyway 概念 | custom 协议字段 |
|---|---|
| payment intent | `order_id` = `provider_order_id` |
| paid webhook | `type = payment.succeeded` |
| refund webhook | `type = payment.refunded`，`amount_cents` 为退款金额 |
| subscription renewal | `type = subscription.renewed`，`data.order_id` 用续费的引擎订单号 |
