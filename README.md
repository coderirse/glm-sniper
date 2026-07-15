# GLM Coding Plan 终极抢购助手 v5.0

> 基于 [glm-rush v4.6](https://github.com/qtaxm/glm-rush)、[miaosha-GLM v1.4.2](https://github.com/Rocke1001feller/miaosha-GLM)、[glm-coding-grabber](https://github.com/Spanky96/glm-coding-grabber) 三个实战项目源码整合优化。

## 核心功能

| 功能 | 说明 |
|------|------|
| ⚡ 极速并发 | 前8秒12路并发，之后6路持续重试 |
| 🔑 验证码预取 | 提前批量获取腾讯验证码ticket，并存池注入请求 |
| 🛡 反检测 | JSON.parse拦截（售罄→有货）、请求指纹随机化、Vue组件patch |
| 🕐 高精度定时 | 服务器时间校准 + 10ms轮询 + 预热连接池 |
| 🔄 弹窗恢复 | 自动关闭错误弹窗 → 回注成功响应 → 二次触发支付 |
| 💰 Vue强制支付 | 绕过页面限制直接设置 `payDialogVisible=true` |
| 🎨 Shadow DOM面板 | 独立样式、可拖拽、实时统计 |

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
2. 等页面加载完毕后，右上角会出现浮动面板
3. **手动点击一次"购买"或"特惠订阅"按钮**（让脚本捕获请求参数）
4. 脚本会自动同步服务器时间并设定抢购定时
5. 到时间自动开抢，或按 `Alt+S` 手动触发

## 操作指南

### 快捷键

| 快捷键 | 功能 |
|--------|------|
| `Alt + S` | 立即开始抢购 |
| `Alt + X` | 停止抢购 |
| `Alt + H` | 显示/隐藏面板 |
| `Alt + P` | 手动预取验证码 |
| `Alt + T` | 重新同步服务器时间 |

### 面板说明

```
┌──────────────────────────────────┐
│ ⚡ GLM 抢购 v5.0              − │
├──────────────────────────────────┤
│       🟢 等待中 / 重试中         │
│ 已捕获: POST .../pay/preview     │
│  重试: 0   成功: 0   错误: 0     │
│ 并发[6] 极速[12] 上限[3000]     │
│ 定时[10:00:00] [设定] -15.3s    │
│ [▶ 极速抢购]  [预热] [取验证码]  │
│ ── 日志区域 ─────────────────── │
│ Alt+S 抢购 | Alt+X 停止 | ...   │
└──────────────────────────────────┘
```

### 参数调优建议

- **并发数**：网络好设8-10，一般设5-6
- **极速并发**：前8秒的并发数，建议12-15
- **重试上限**：建议2000-5000
- **验证码预取**：建议提前20秒点"取验证码"

### 典型流程

```
1. 打开页面 → 登录
2. 手动点一下"购买"按钮 → 脚本捕获参数
3. 脚本自动设定10:00定时
4. 10:00前20秒 → 自动预取验证码
5. 10:00前3秒 → 自动预热连接
6. 10:00:00 → 自动开抢！（前8秒12路极速并发）
7. 抢到 → 自动触发支付弹窗
8. 抢不到 → 持续重试直到上限
```

## 抢购原理

### 请求链路

```
用户点击购买
  → POST /api/biz/pay/preview  { productId, ticket, randstr }
  → 返回 { code: 200, data: { bizId } }  ← 抢到了！
  → GET /api/biz/pay/check?bizId=xxx     ← 校验
  → 页面弹出支付二维码
```

### 为什么能抢到

1. **并发轰炸**：同时发送12个请求，只要其中一个命中库存就能抢到
2. **验证码预取**：提前获取多个有效ticket，避免临时弹验证码浪费时间
3. **零延迟爆发**：前30轮不加延迟，全速冲刺
4. **反售罄屏蔽**：即使服务端返回售罄，页面也不会灰掉按钮
5. **Vue组件操控**：绕过前端所有校验，直接设置支付弹窗

### 错误码说明

| code | 含义 | 脚本行为 |
|------|------|----------|
| 200 + bizId | 抢到了！ | → check校验 → 弹支付 |
| 200 + null bizId | 售罄 | → 重试 |
| 555 | 系统繁忙(限流) | → 重试 |
| 500 + 验证码异常 | ticket过期 | → 自动换下一个 |
| EXPIRE(check) | bizId过期 | → 立即重试 |

## 注意事项

1. **必须登录** — 脚本需要你的登录Cookie
2. **不要关闭页面** — 抢购进行中会阻止关闭
3. **网络稳定** — 建议用有线网络，WiFi延迟高
4. **提前测试** — 提前一天测试流程是否正常
5. **验证码有效5分钟** — 不要太早预取

## 免责声明

本脚本仅供学习研究使用。使用脚本抢购可能违反智谱平台的服务条款，请自行承担风险。

## Credits

基于以下开源项目整合优化：
- [glm-rush](https://github.com/qtaxm/glm-rush) — 并发重试引擎
- [miaosha-GLM](https://github.com/Rocke1001feller/miaosha-GLM) — 验证码预取 + 射击计划
- [glm-coding-grabber](https://github.com/Spanky96/glm-coding-grabber) — OCR验证码识别
