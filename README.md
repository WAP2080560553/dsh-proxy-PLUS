# proxy — DeepSeek Harness 局域网代理插件

让 DeepSeek Harness 的全部出站流量（模型请求、搜索、插件、子进程）强制经过指定的
HTTP / HTTPS / SOCKS4 / SOCKS5 代理，支持「不代理的地址列表」；不读取也不修改 Windows 系统代理。
适用于只能通过局域网代理访问外网的电脑。

## 下载

- 插件包（`.tgz`，推荐）：[proxy-0.1.1.tgz](https://github.com/WAP2080560553/dsh-proxy-PLUS/releases/download/v0.1.1/proxy-0.1.1.tgz)
- 完整目录（`.zip`，含源码与测试）：[dsh-lan-proxy-0.1.1.zip](https://github.com/WAP2080560553/dsh-proxy-PLUS/releases/download/v0.1.1/dsh-lan-proxy-0.1.1.zip)

源码与发布页：<https://github.com/WAP2080560553/dsh-proxy-PLUS>

## 安装到另一台电脑

目标电脑需要 **DeepSeek Harness 0.3.0-rc.2 或更新版本**（`engines.dsh` 要求），且不需要联网下载依赖——
本插件只使用 Node 内置模块，安装包是自包含的。

### 方式 A：压缩包（推荐）

1. 从上面的「下载」链接下载 `proxy-0.1.1.tgz`，复制到目标电脑任意目录，例如 `D:\Downloads\proxy-0.1.1.tgz`。
2. 打开 DSH，进入 **设置 → 插件**（或插件管理页），点击 **添加插件**。
3. 在「包名或地址」里填入该 `.tgz` 的**绝对路径**（如 `D:\Downloads\proxy-0.1.1.tgz`），点击安装。
   安装完成后在插件列表里确认 `proxy` 已启用；刷新页面即可在 **设置** 里看到「网络代理」。

> 也可以让 DSH 里的 agent 调用 `plugin_manager` 的 `install_bundle`，target 填 `.tgz` 的绝对路径。

### 方式 B：目录安装

1. 下载并解压 `dsh-lan-proxy-0.1.1.zip` 到目标电脑，例如 `D:\dsh-lan-proxy`。
2. DSH → **设置 → 插件 → 添加插件**，在「包名或地址」里填解压后的目录绝对路径（如 `D:\dsh-lan-proxy`）。
3. 安装完成后同样在插件列表确认 `proxy` 已启用。

## 使用

1. 刷新当前 Web GUI 页面，打开 **设置 → 网络代理**。
2. 选择协议（HTTP / HTTPS / SOCKS4 / SOCKS5 / SOCKS5H），填写代理地址和端口；有认证则填账号密码。
3. 「不代理的地址」每行一个，支持域名、`*.example.com`、IP、CIDR（`10.0.0.0/8`）、`host:port`。
   `localhost`、`127.0.0.1`、`::1` 始终直连，保证 DSH 自身本地通信不受影响。
4. 打开总开关并保存，立即生效；可用「测试连接」验证代理连通性（默认探测 `api.deepseek.com:443`）。

配置保存在 `%USERPROFILE%\.dsh\lan-proxy\state.json`（权限 0600，内含代理密码）。

## 覆盖范围

开启后：

- **DSH Host 进程**：`fetch`（undici 全局 dispatcher）与 `node:http` / `node:https`（包括显式创建的 Agent）全部经本机回环中继（127.0.0.1 随机端口）转发到上游代理。
- **子进程**：注入 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` 与 `NODE_USE_ENV_PROXY=1`，`pnpm`、`git`、`curl`、MCP 子进程等均继承。
- **完全不读取也不修改 Windows 系统代理**（不碰注册表、WinHTTP、IE 设置）；关闭开关即恢复直连并还原环境变量。

已知边界：Electron 主进程 / 渲染进程自身的网络栈，以及会主动清空环境变量的 PTC 运行时子进程不走本插件。

## 目录结构

- `index.js` — Host 入口：状态持久化 + `/proxy/api/*`（state / save / toggle / test）
- `lib/engine.cjs` — 代理引擎（undici dispatcher、node:http/https 补丁、子进程环境变量）
- `lib/relay.cjs` — 本机回环中继
- `lib/tunnel.cjs` — HTTP CONNECT / HTTPS / SOCKS4 / SOCKS5 / SOCKS5H 握手
- `lib/config.cjs` — 配置校验与不代理列表匹配
- `lib/store.cjs` — 状态文件读写
- `lib/patch.cjs` — node:http/https Agent 补丁
- `client.js` — 设置页 GUI
- `docs/DETAIL.md` — 详细说明
- `test/` — 引擎测试与 API 测试（可选运行）

## 许可证

本项目采用 [MIT License](LICENSE) 发布：可以自由使用、复制、修改、合并、发布、分发、再许可和/或出售，
包括商业用途；但必须保留版权声明与许可声明（署名 **WAP2080560553**）。
