# 网络代理（proxy）

为 DeepSeek Harness 提供局域网代理开关：把 DSH 进程及其子进程的**全部出站流量**强制经过一台 HTTP / HTTPS / SOCKS4 / SOCKS5 代理服务器，并支持不代理的地址列表。适用于只能通过局域网代理访问外网的电脑。

插件**不读取、不修改 Windows 系统代理**（注册表 `Internet Settings`、WinHTTP、PAC 均不触碰），也不会沿用启动环境里的系统代理配置。

## 设置界面

打开 DSH 的「设置」→「网络代理」：

- **启用 LAN 代理**：总开关。开启立即生效，关闭立即恢复直连，无需重启。
- **协议**：`HTTP`、`HTTPS`（到代理服务器本身走 TLS）、`SOCKS4`、`SOCKS5`（本地解析域名）、`SOCKS5H`（由代理端解析域名）。
- **服务器地址 / 端口**：只填主机名或 IP，例如 `192.168.1.10`，不要带 `http://`。
- **用户名 / 密码**：可选。HTTP/HTTPS 代理使用 `Proxy-Authorization: Basic`；SOCKS5 使用用户名密码认证；SOCKS4 只支持用户 ID（填在“用户名”中），不支持密码，域名目标按 SOCKS4a 发送。
- **不代理的地址**：每行一个主机名、IP 或 IPv4 网段。
  - `10.0.0.5`、`10.0.0.5:8080`、`10.0.0.0/8`、`.example.com`、`example.com`（同时匹配子域名）、`*`（全部直连）。
  - `localhost`、`127.0.0.1`、`::1` **始终直连**（DSH 本机服务与插件本机中继必须直连，否则会形成回环）。
- **保存并应用**：写入配置并立即重建代理链路。
- **测试代理连接**：用当前表单里的代理配置尝试通过代理建立到 `api.deepseek.com:443` 的隧道，显示耗时或错误原因。

配置保存在 `<DSH_HOME>/lan-proxy/state.json`（默认 `C:\Users\<用户>\.dsh\lan-proxy\state.json`），文件权限 0600，仅当前用户可读。密码以明文保存在该文件中，请勿共享此文件。

## 工作原理

插件启用后同时接管四层出站路径，全部汇聚到插件内置的**本机回环中继**（`127.0.0.1:39731` 起，端口被占用时顺延，最终回退到随机端口）：

1. **本机中继**（`lib/relay.cjs`）：一个只监听 `127.0.0.1` 的 HTTP 代理。它接收 `CONNECT` 与绝对 URL 请求，根据协议用 `lib/tunnel.cjs` 完成到上游代理的握手（HTTP CONNECT、HTTPS CONNECT、SOCKS4/4a、SOCKS5/5h），命中不代理列表时直接连接目标。
2. **undici 全局调度器**（`lib/engine.cjs`）：把 `undici.setGlobalDispatcher` 换成一个按 origin 分流的 Agent。DSH 自带的 undici（`app.asar/dsh/node_modules/undici`）以及进程内其他 undici 副本、Node 内置 `fetch` 都通过它发请求；非直连目标走本机中继。
3. **node:http / node:https**（`lib/patch.cjs`）：替换 `http.Agent.prototype.createConnection` 与 `https.Agent.prototype.createConnection`，让 `got`、OpenTelemetry 导出器、`ws`、`node:https` 直连等不走 undici 的请求也通过中继建立 CONNECT 隧道（https 在隧道上做端到端 TLS）。
4. **子进程环境变量**：设置 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY`（含小写形式）与 `NODE_USE_ENV_PROXY=1`，全部指向 `http://127.0.0.1:<中继端口>`。这样 `git`、`pnpm`、`npx`、`curl`、Node 子进程（MCP 服务器等）无需理解 SOCKS 也能统一走中继；DSH 的 `dsh-subprocess` 会把这些变量传给子进程（它只过滤含 KEY/PASSWORD/SECRET/TOKEN 的名字和 `DSH_*` 前缀）。`NO_PROXY` 同时包含用户列表与本机回环地址。

关闭开关或卸载插件时，以上四层都会恢复原状：恢复原全局调度器、还原 `createConnection`、还原环境变量、关闭中继。

## 覆盖范围与已知限制

- **覆盖**：DSH 主进程里的 `fetch`（模型请求、网页搜索/抓取、MCP HTTP、插件市场/搜索、遥测等）、`node:http/https` 请求，以及启动时继承了环境变量的子进程（`git`、`pnpm`、`npx`、`curl`、Node 子进程等）。
- **不覆盖**：
  - Electron 主进程与渲染进程（窗口/Chromium 网络栈）：插件运行在 DSH 的 Node 宿主进程内，无法改写它们；它们的系统代理设置不会被本插件修改。DSH 网页界面本身访问 `127.0.0.1`，不受影响。
  - 已在本插件启用前启动并长期运行的子进程：它们不会重新读取环境变量。
  - PTC 程序 worker：DSH 会主动清空它的环境变量，且其 `fetch` 不继承宿主进程的全局调度器。
  - 自行写死直连、不读取环境变量也不使用 `http.Agent` 的第三方原生程序。
- 浏览器/网页端插件若在浏览器里直接 `fetch` 外网，属于 Chromium 网络栈，不在本插件控制范围内。
- 需要 Node 24+ 的子进程才能识别 `NODE_USE_ENV_PROXY`；更旧的 Node 子进程若不读代理环境变量，会直连。
- 本插件只处理“出站到外网/局域网”的流量；`127.0.0.1`、`localhost` 始终直连。

## 排查

- 设置页状态显示“启动失败”时，下方会给出原因（如端口监听失败、配置不合法）；修正后点“保存并应用”。
- 点“测试代理连接”可快速确认代理地址、端口、账号密码与协议是否正确。
- 如果开启后某个本地服务连不上，检查不代理列表是否误填了 `*`；`*` 会让所有目标（除本机回环）直连，等于关闭代理效果。
- 本机中继固定从 39731 开始尝试；若被占用会自动换端口，状态栏会显示实际端口。

## 许可证

本项目采用 [MIT License](../LICENSE) 发布：可以自由修改、分发与商用，但必须保留版权声明与署名 **WAP2080560553**。
