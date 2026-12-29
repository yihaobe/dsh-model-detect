# dsh-model-detect

DeepSeek Harness 模型指纹检测插件。

## 设计

- Host 侧加载 `lmfpd-sdk`，避免把 Node-only SDK 打进 Web Client。
- 使用 `generateChallenges()` 生成三组样本。
- 每组样本通过 DSH 的 `ctx.llm.stream()` 以独立请求发送，不读取或暴露 API Key、Base URL。
- Client 侧通过 DSH 当前版本的 `main` 与 `sidebar.panellist` slot 注册左侧栏入口，展示样本、选择已配置的供应商/模型、启动检测并展示排名结果。

一次检测会发起 3 次模型请求，可能产生供应商费用。
