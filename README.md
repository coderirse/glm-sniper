# GLM Coding Plan 终极抢购助手 v5.1

> 全自动版：自动提取登录态 → 获取商品列表 → 预取验证码 → 并发抢购 → 创建支付。
> **完全不需要手动点击页面按钮。**

基于 [glm-rush v4.6](https://github.com/qtaxm/glm-rush)、[miaosha-GLM v1.4.2](https://github.com/Rocke1001feller/miaosha-GLM)、[glm-coding-grabber](https://github.com/Spanky96/glm-coding-grabber) 三个实战项目源码整合优化。

## 核心功能

| 功能 | 说明 |
|------|------|
| 🤖 全自动 | 自动提取Cookie+localStorage登录态，自动调batch-preview拿productId |
| ⚡ 极速并发 | 前8秒16路并发，之后8路持续重试 |
| 🔑 验证码预取 | 提前批量获取腾讯验证码ticket，池耗尽自动补充 |
| 💳 自动支付 | 抢到后自动调create-sign创建支付订单，弹出支付链接 |
| 🛡 反检测 | JSON.parse拦截（售罄→有货）、请求指纹随机化、Vue组件patch |
| 🕐 高精度定时 | 服务器时间校准 + 10ms轮询 + 自动预热 |
| 🎯 智能选品 | 支持筛选套餐(Lite/Pro/Max)和周期(月/季/年)，默认选最便宜 |
| 🎨 Shadow DOM面板 | 独立样式、可拖拽、实时统计、登录态/商品信息可见 |

## 安装步骤

### 1. 安装 Tampermonkey

Chrome: https://chrome.google.com/webstore/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo

Edge: https://microsoftedge.microsoft.com/addons/detail/tampermonkey/iikmkjmpaadaobahmlepeloendndfphd

### 2. 安装脚本

1. 打开 Tampermonkey → 管理面板 → 工具（Utilities）
2. 点击 "Import from file" → 选择 `glm-sniper.user.js`
3. 或直接：新建脚本 → 粘贴全部代码 → 保存

### 3. 使用

1. 打开 https://www.bigmodel.cn/glm-coding 并**登录**
2. 右上角浮动面板自动显示 → 脚本自动提取登录态、获取商品列表
3. 面板显示 "✅ 就绪" + 目标商品信息 → 一切就绪
4. 到时间自动开抢，或按 `Alt+S` 手动触发
5. **全程不需要点击页面上的任何按钮**

## 自动化流程

```
页面加载
  ├─ 步骤1: Cookie → bigmodel_token_production (JWT)
  │         localStorage → Bigmodel-Organization, Bigmodel-Project
  ├─ 步骤2: POST /api/biz/pay/batch-preview → 获取所有商品
  │         自动选目标: 最便宜 / 你指定的套餐+周期
  ├─ 步骤3: 腾讯验证码预取 (20秒前自动触发)
  ├─ 步骤4: 连接预热 (3秒前)
  └─ 步骤5: ⏰ 到时间!
            ├─ POST /api/biz/pay/preview  (16路并发轰炸)
            │   { productId, ticket, randstr, invitationCode: "" }
            ├─ 抢到! → bizId
            ├─ POST /api/biz/pay/create-sign
            │   { productId, customerId, bizId, payType }
            └─ 弹出支付链接/二维码 🎉
```

## 操作指南

### 快捷键

| 快捷键 | 功能 |
|--------|------|
| `Alt + S` | 立即开始抢购 |
| `Alt + X` | 停止抢购 |
| `Alt + H` | 显示/隐藏面板 |
| `Alt + P` | 手动预取验证码 |
| `Alt + R` | 刷新Auth + 商品列表 |
| `Alt + T` | 重新同步服务器时间 |

### 面板说明

```
┌──────────────────────────────────────┐
│ 🚀 GLM 全自动抢购 v5.1            − │
├──────────────────────────────────────┤
│         ✅ 就绪 / ⚡重试中           │
│ 登录态: ✅ ....abc123               │
│ 目标商品: Lite | yearly | ¥199      │
│  重试: 0   成功: 0   错误: 0  码:5  │
│ 并发[8] 极速[16] 套餐[自动▼]       │
│ 周期[自动▼] 定时[10:00:00] [设定]   │
│ [▶ 极速抢购]  [■ 停止]  [取码+准备] │
│ ── 日志区域 ─────────────────────── │
│ Alt+S 抢购 | Alt+R 刷新 | ...       │
└──────────────────────────────────────┘
```

### 配置选项

| 参数 | 默认值 | 说明 |
|------|--------|------|
| 并发 | 8 | 普通模式并发路数 |
| 极速并发 | 16 | 前8秒的更高并发路数 |
| 套餐 | 自动 | Lite / Pro / Max，自动=选最便宜 |
| 周期 | 自动 | 月付 / 季付 / 年付，自动=选最便宜 |
| 定时 | 10:00:00 | 每天自动抢购时间（北京时间） |

### 参数调优建议

- **并发数**：网络好设10-12，一般设6-8
- **极速并发**：前8秒的并发数，设16-20
- **验证码预取**：脚本自动管理，定时前20秒预取5个
- **套餐选择**：抢的人少的更容易中，比如 Lite 比 Pro 竞争小

## 抢购原理

### API 链路

```
POST /api/biz/pay/batch-preview  { invitationCode: "" }
  → 返回 productList[{ productId, soldOut, payAmount, ... }]

POST /api/biz/pay/preview  { productId, ticket, randstr, invitationCode: "" }
  → 返回 { code: 200, data: { bizId, customerId, ... } }  ← 抢到了！

POST /api/biz/pay/create-sign  { productId, customerId, bizId, payType: "ALI" }
  → 返回 { code: 200, data: { orderId, payUrl, qrCode, ... } }  ← 支付链接

GET /api/biz/pay/check?bizId=xxx  ← 轮询支付状态
```

### 除了并发还能怎么提高成功率

1. **验证码预取**：提前拿到5个ticket，免去抢购时弹验证码的延迟
2. **请求指纹随机化**：每次请求随机X-Request-Id/UA权重，降低被限流概率
3. **JSON.parse拦截**：即使服务端返回售罄/繁忙，脚本也强制改写，确保后续请求不受影响
4. **Vue组件patch**：绕过前端isServerBusy/soldOut状态
5. **连接预热**：提前建立TCP连接，省去TLS握手时间
6. **服务器时间校准**：±2ms精度，确保在开抢瞬间发出请求

### 错误码说明

| code | 含义 | 脚本行为 |
|------|------|----------|
| 200 + bizId | 抢到了！ | → 自动调create-sign → 弹支付 |
| 200 + null bizId | 售罄 | → 重试 |
| 555 | 系统繁忙(限流) | → 重试 |
| 500 + 验证码异常 | ticket过期/无效 | → 自动换下一个ticket |
| EXPIRE(check) | bizId过期 | → 立即重试 |

## 注意事项

1. **必须登录** — 脚本需要Cookie中的 `bigmodel_token_production`
2. **不要关闭页面** — 抢购进行中会阻止关闭
3. **网络稳定** — 建议用有线网络，WiFi延迟高
4. **提前打开页面** — 提前几分钟打开页面，让脚本完成初始化
5. **验证码有效5分钟** — 脚本会自动管理过期时间
6. **支付宝/微信** — 默认支付宝(`payType: 'ALI'`)，要改微信在脚本开头的`DEFAULT_CFG`里改`payType: 'WX'`

## 免责声明

本脚本仅供学习研究使用。使用脚本抢购可能违反智谱平台的服务条款，请自行承担风险。

## Credits

基于以下开源项目整合优化：
- [glm-rush](https://github.com/qtaxm/glm-rush) — 并发重试引擎 + fetch/XHR拦截
- [miaosha-GLM](https://github.com/Rocke1001feller/miaosha-GLM) — 验证码预取 + Auth提取 + 商品探测
- [glm-coding-grabber](https://github.com/Spanky96/glm-coding-grabber) — OCR验证码识别 + Python识别服务
