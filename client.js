// DSH LAN proxy plugin (settings GUI).
// Loaded by __ModuleLoader__; styles are inline, controls are plain React
// elements, theme colours use --dsw-alias-* variables.
window.__ModuleLoader__.load({
  id: 'proxy',
  factory: function (require) {
    var React = require('react')
    var module = { exports: {} }
    var exports = module.exports

    var NS = 'proxy'
    var API = '/proxy/api'
    var inject = ['slots', 'locale']

    var tr = function (key) { return key }

    var PROTOCOL_OPTIONS = [
      { value: 'http', label: 'HTTP' },
      { value: 'https', label: 'HTTPS' },
      { value: 'socks4', label: 'SOCKS4' },
      { value: 'socks5', label: 'SOCKS5' },
      { value: 'socks5h', label: 'SOCKS5H' },
    ]

    var DEFAULT_PORTS = { http: 80, https: 443, socks4: 1080, socks5: 1080, socks5h: 1080 }

    function h(type, props) {
      var children = Array.prototype.slice.call(arguments, 2)
      return React.createElement.apply(null, [type, props].concat(children))
    }

    function api(path, body) {
      var init = { headers: { 'x-dsh-proxy': '1' } }
      if (body === undefined) {
        init.method = 'GET'
      } else {
        init.method = 'POST'
        init.headers['Content-Type'] = 'application/json'
        init.body = JSON.stringify(body)
      }
      return fetch(API + path, init).then(function (res) {
        return res.json().catch(function () { return {} }).then(function (json) {
          if (!res.ok || json.ok === false) throw new Error(json.error || ('HTTP ' + res.status))
          return json
        })
      })
    }

    var COLORS = {
      text: 'var(--dsw-alias-label-primary)',
      muted: 'var(--dsw-alias-label-secondary)',
      border: 'var(--dsw-alias-border-l1)',
      borderStrong: 'var(--dsw-alias-border-l2)',
      card: 'var(--dsw-alias-bg-layer-1)',
      inset: 'var(--dsw-alias-bg-layer-2)',
      brand: 'var(--dsw-alias-brand-primary)',
      ok: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      bad: 'var(--dsw-alias-state-error-primary)',
      idle: 'var(--dsw-alias-state-idle-primary)',
    }

    var S = {
      root: { display: 'flex', flexDirection: 'column', gap: 14, padding: '4px 2px 28px', color: COLORS.text, fontSize: 13 },
      header: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' },
      title: { margin: 0, fontSize: 17, fontWeight: 600, lineHeight: '24px' },
      subtitle: { margin: '4px 0 0', fontSize: 12.5, lineHeight: '19px', color: COLORS.muted, maxWidth: 680 },
      card: { border: '1px solid ' + COLORS.border, background: COLORS.card, borderRadius: 12, padding: '14px 16px' },
      cardTitle: { margin: '0 0 2px', fontSize: 13.5, fontWeight: 600 },
      cardHint: { margin: 0, fontSize: 12, lineHeight: '18px', color: COLORS.muted },
      row: { display: 'flex', alignItems: 'center', gap: 12, justifyContent: 'space-between', padding: '10px 0' },
      rowMain: { display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 },
      label: { fontSize: 13, fontWeight: 500 },
      value: { fontSize: 12, color: COLORS.muted, lineHeight: '18px' },
      grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '10px 14px', marginTop: 10 },
      field: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 },
      fieldWide: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, gridColumn: '1 / -1' },
      fieldLabel: { fontSize: 12, color: COLORS.muted },
      input: {
        border: '1px solid ' + COLORS.borderStrong, background: COLORS.inset, color: COLORS.text, borderRadius: 8,
        padding: '6px 9px', fontSize: 12.5, fontFamily: 'inherit', lineHeight: '18px', outline: 'none',
        width: '100%', boxSizing: 'border-box',
      },
      textarea: {
        border: '1px solid ' + COLORS.borderStrong, background: COLORS.inset, color: COLORS.text, borderRadius: 8,
        padding: '6px 9px', fontSize: 12.5, fontFamily: 'inherit', lineHeight: '18px', outline: 'none',
        width: '100%', boxSizing: 'border-box', minHeight: 84, resize: 'vertical',
      },
      btn: {
        appearance: 'none', border: '1px solid ' + COLORS.borderStrong, background: 'transparent', color: COLORS.text,
        borderRadius: 8, padding: '6px 14px', fontSize: 12.5, lineHeight: '18px', cursor: 'pointer', fontFamily: 'inherit',
        whiteSpace: 'nowrap',
      },
      btnPrimary: {
        appearance: 'none', border: '1px solid ' + COLORS.brand, background: COLORS.brand, color: '#fff',
        borderRadius: 8, padding: '6px 14px', fontSize: 12.5, fontWeight: 500, lineHeight: '18px', cursor: 'pointer',
        fontFamily: 'inherit', whiteSpace: 'nowrap',
      },
      pill: { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11.5, lineHeight: '16px', padding: '2px 8px', borderRadius: 999 },
      dot: { width: 6, height: 6, borderRadius: 3, display: 'inline-block' },
      switch: function (on) {
        return {
          appearance: 'none', border: 'none', padding: 0, width: 38, height: 22, borderRadius: 11, cursor: 'pointer',
          position: 'relative', background: on ? COLORS.brand : COLORS.borderStrong, transition: 'background 120ms ease',
          flex: '0 0 auto',
        }
      },
      knob: function (on) {
        return {
          position: 'absolute', top: 2, left: 2, width: 18, height: 18, borderRadius: 9, background: '#fff',
          boxShadow: '0 1px 2px rgba(0,0,0,0.25)', transition: 'transform 120ms ease',
          transform: on ? 'translateX(16px)' : 'translateX(0)',
        }
      },
      error: {
        border: '1px solid ' + COLORS.bad, color: COLORS.bad, background: 'transparent', borderRadius: 8,
        padding: '8px 10px', fontSize: 12.5, lineHeight: '18px', wordBreak: 'break-word',
      },
      toast: {
        border: '1px solid ' + COLORS.ok, color: COLORS.ok, background: 'transparent', borderRadius: 8,
        padding: '8px 10px', fontSize: 12.5, lineHeight: '18px',
      },
      actions: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
      hint: { fontSize: 12, lineHeight: '18px', color: COLORS.muted },
    }

    function formFromState(state) {
      var proxy = (state && state.proxy) || {}
      return {
        enabled: Boolean(state && state.enabled),
        protocol: proxy.protocol || 'http',
        host: proxy.host || '',
        port: String(proxy.port == null ? 8080 : proxy.port),
        username: proxy.username || '',
        password: proxy.password || '',
        noProxy: ((state && state.noProxy) || []).join('\n'),
      }
    }

    function proxyPayload(form) {
      return {
        protocol: form.protocol,
        host: String(form.host || '').trim(),
        port: Number(form.port),
        username: form.username || '',
        password: form.protocol === 'socks4' ? '' : (form.password || ''),
      }
    }

    function Toggle(props) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': props.checked ? 'true' : 'false',
        'aria-label': props.label,
        disabled: Boolean(props.disabled),
        onClick: function () {
          if (!props.disabled) props.onChange(!props.checked)
        },
        style: S.switch(Boolean(props.checked)),
      }, h('span', { style: S.knob(Boolean(props.checked)) }))
    }

    function SettingsPanel() {
      var formState = React.useState(formFromState(null))
      var form = formState[0]
      var setForm = formState[1]
      var dataState = React.useState(null)
      var data = dataState[0]
      var setData = dataState[1]
      var loadingState = React.useState(true)
      var loading = loadingState[0]
      var setLoading = loadingState[1]
      var busyState = React.useState('')
      var busy = busyState[0]
      var setBusy = busyState[1]
      var errorState = React.useState('')
      var error = errorState[0]
      var setError = errorState[1]
      var toastState = React.useState('')
      var toast = toastState[0]
      var setToast = toastState[1]
      var testState = React.useState(null)
      var testResult = testState[0]
      var setTestResult = testState[1]

      var load = React.useCallback(function () {
        return api('/state').then(function (json) {
          setData(json)
          setForm(formFromState(json.state))
          setError('')
        }).catch(function (err) {
          setError((tr('loadFail') || '') + (err.message || ''))
        }).finally(function () {
          setLoading(false)
        })
      }, [])

      React.useEffect(function () {
        load()
      }, [load])

      var status = data && data.status ? data.status : null
      var active = Boolean(status && status.active)

      function toggle(next) {
        if (busy) return
        setBusy('toggle')
        setError('')
        setToast('')
        api('/toggle', { enabled: next }).then(function (json) {
          setData(json)
          setForm(function (prev) { return Object.assign({}, prev, { enabled: Boolean(json.state.enabled) }) })
          setToast(next ? tr('toggledOn') : tr('toggledOff'))
        }).catch(function (err) {
          setError(err.message || tr('loadFail'))
        }).finally(function () {
          setBusy('')
        })
      }

      function save() {
        if (busy) return
        setBusy('save')
        setError('')
        setToast('')
        api('/save', { enabled: Boolean(form.enabled), proxy: proxyPayload(form), noProxy: form.noProxy }).then(function (json) {
          setData(json)
          setForm(formFromState(json.state))
          setToast(tr('saved'))
        }).catch(function (err) {
          setError(err.message || tr('loadFail'))
        }).finally(function () {
          setBusy('')
        })
      }

      function test() {
        if (busy) return
        setBusy('test')
        setError('')
        setTestResult(null)
        api('/test', { proxy: proxyPayload(form) }).then(function (json) {
          setTestResult(json.result || null)
        }).catch(function (err) {
          setError(err.message || tr('loadFail'))
        }).finally(function () {
          setBusy('')
        })
      }

      function changeProtocol(next) {
        setForm(function (prev) {
          var port = prev.port
          if (String(prev.port) === String(DEFAULT_PORTS[prev.protocol])) port = String(DEFAULT_PORTS[next] || 8080)
          return Object.assign({}, prev, { protocol: next, port: port, password: next === 'socks4' ? '' : prev.password })
        })
      }

      function setField(name) {
        return function (ev) {
          var value = ev && ev.target ? ev.target.value : ''
          setForm(function (prev) {
            var next = Object.assign({}, prev)
            next[name] = value
            return next
          })
        }
      }

      var statusColor = active ? COLORS.ok : (status && status.error ? COLORS.bad : COLORS.idle)
      var statusText = active
        ? tr('statusOn') + (status && status.relayPort ? ' · 127.0.0.1:' + status.relayPort : '')
        : (status && status.error ? tr('statusError') : tr('statusOff'))

      return h('div', { style: S.root },
        h('div', { style: S.header },
          h('div', null,
            h('h2', { style: S.title }, tr('title')),
            h('p', { style: S.subtitle }, tr('subtitle')))),

        loading && !data
          ? h('div', { style: S.card }, h('p', { style: S.cardHint }, tr('loading')))
          : null,

        h('div', { style: S.card },
          h('div', { style: S.row },
            h('div', { style: S.rowMain },
              h('div', { style: S.label }, tr('enable')),
              h('div', { style: S.value },
                h('span', { style: S.pill },
                  h('span', { style: Object.assign({}, S.dot, { background: statusColor }) }),
                  statusText),
                status && status.proxyUrl ? '  ' + status.proxyUrl : ''),
              h('div', { style: S.value }, tr('enableHint'))),
            h(Toggle, {
              checked: Boolean(form.enabled),
              disabled: Boolean(busy),
              label: tr('enable'),
              onChange: toggle,
            }))),

        h('div', { style: S.card },
          h('div', null,
            h('div', { style: S.cardTitle }, tr('proxyTitle')),
            h('p', { style: S.cardHint }, tr('proxyHint'))),
          h('div', { style: S.grid },
            h('label', { style: S.field },
              h('span', { style: S.fieldLabel }, tr('protocol')),
              h('select', { style: S.input, value: form.protocol, onChange: function (ev) { changeProtocol(ev.target.value) } },
                PROTOCOL_OPTIONS.map(function (opt) {
                  return h('option', { key: opt.value, value: opt.value }, opt.label)
                }))),
            h('label', { style: S.field },
              h('span', { style: S.fieldLabel }, tr('host')),
              h('input', {
                style: S.input, type: 'text', value: form.host, spellCheck: false, autoComplete: 'off',
                placeholder: tr('hostPlaceholder'), onChange: setField('host'),
              })),
            h('label', { style: S.field },
              h('span', { style: S.fieldLabel }, tr('port')),
              h('input', {
                style: S.input, type: 'text', inputMode: 'numeric', value: form.port,
                placeholder: String(DEFAULT_PORTS[form.protocol] || 8080), onChange: setField('port'),
              })),
            h('label', { style: S.field },
              h('span', { style: S.fieldLabel }, tr('username')),
              h('input', {
                style: S.input, type: 'text', value: form.username, spellCheck: false, autoComplete: 'off',
                placeholder: tr('optional'), onChange: setField('username'),
              })),
            h('label', { style: S.field },
              h('span', { style: S.fieldLabel }, tr('password')),
              h('input', {
                style: S.input, type: 'password', value: form.password, autoComplete: 'off',
                disabled: form.protocol === 'socks4',
                placeholder: form.protocol === 'socks4' ? tr('socks4NoPassword') : tr('optional'),
                onChange: setField('password'),
              })))),
        h('p', { style: S.hint }, form.protocol === 'socks4' ? tr('socks4Hint') : tr('protocolHint')),

        h('div', { style: S.card },
          h('div', null,
            h('div', { style: S.cardTitle }, tr('noProxyTitle')),
            h('p', { style: S.cardHint }, tr('noProxyHint'))),
          h('div', { style: S.grid },
            h('label', { style: S.fieldWide },
              h('textarea', {
                style: S.textarea, value: form.noProxy, spellCheck: false,
                placeholder: tr('noProxyPlaceholder'), onChange: setField('noProxy'),
              }))),
          data && data.effectiveNoProxy
            ? h('p', { style: Object.assign({}, S.hint, { marginTop: 8 }) },
              tr('effectiveNoProxy') + ': ' + data.effectiveNoProxy.join(', '))
            : null),

        h('div', { style: S.actions },
          h('button', {
            type: 'button', style: S.btnPrimary, disabled: Boolean(busy), onClick: save,
          }, busy === 'save' ? tr('saving') : tr('save')),
          h('button', {
            type: 'button', style: S.btn, disabled: Boolean(busy), onClick: test,
          }, busy === 'test' ? tr('testing') : tr('test')),
          h('button', {
            type: 'button', style: S.btn, disabled: Boolean(busy), onClick: load,
          }, tr('reload'))),

        testResult
          ? h('div', { style: Object.assign({}, testResult.ok ? S.toast : S.error) },
            testResult.ok
              ? tr('testOk') + ' · ' + testResult.target + ' · ' + testResult.ms + ' ms'
              : tr('testFail') + ' ' + (testResult.error || ''))
          : null,

        error ? h('div', { style: S.error }, error) : null,
        toast ? h('div', { style: S.toast }, toast) : null,

        h('p', { style: S.hint }, tr('footer')))
    }

    function SectionIcon(props) {
      var size = (props && props.size) || 16
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
        h('path', {
          d: 'M4 8h9a3 3 0 0 1 0 6h-3M13 5l3 3-3 3M20 16h-9a3 3 0 0 1 0-6h3M11 19l-3-3 3-3',
          stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
        }))
    }

    function apply(ctx) {
      ctx.effect(function () {
        return ctx.locale.register(NS, {
          zh: {
            nav: '网络代理',
            title: '网络代理',
            subtitle: '让 DSH 的全部出站流量（模型请求、网页搜索、插件下载、子进程）强制经过下面配置的代理服务器；DSH 不读取也不修改 Windows 系统代理设置。',
            loading: '正在加载…',
            enable: '启用 LAN 代理',
            enableHint: '开启后，DSH 进程及其子进程的所有出站流量都会经过该代理；关闭后恢复直连。',
            statusOn: '运行中',
            statusOff: '已关闭',
            statusError: '启动失败',
            proxyTitle: '代理服务器',
            proxyHint: 'HTTP / HTTPS 表示到代理服务器的连接方式（HTTPS 即用 TLS 连接代理）；SOCKS5H 由代理端解析域名。',
            protocol: '协议',
            host: '服务器地址',
            hostPlaceholder: '例如 192.168.1.10 或 proxy.lan',
            port: '端口',
            username: '用户名',
            password: '密码',
            optional: '可选',
            socks4NoPassword: 'SOCKS4 不支持密码',
            socks4Hint: 'SOCKS4 仅支持用户 ID（填在“用户名”中），不支持密码；域名目标会按 SOCKS4a 发送。',
            protocolHint: 'HTTP / HTTPS 表示到代理服务器的连接方式（HTTPS 即用 TLS 连接代理）；SOCKS5H 由代理端解析域名。',
            noProxyTitle: '不代理的地址',
            noProxyHint: '每行一个主机名、IP 或 IPv4 网段：支持 10.0.0.5、10.0.0.5:8080、10.0.0.0/8、.example.com；example.com 也会匹配其子域名；填 * 表示全部直连。localhost / 127.0.0.1 / ::1 始终直连。',
            noProxyPlaceholder: '每行一个，例如：\n10.0.0.0/8\n.internal.example.com',
            effectiveNoProxy: '当前生效的不代理列表',
            save: '保存并应用',
            saving: '保存中…',
            test: '测试代理连接',
            testing: '测试中…',
            reload: '重新读取',
            saved: '已保存并应用',
            toggledOn: '代理已开启',
            toggledOff: '代理已关闭',
            testOk: '代理连接成功',
            testFail: '代理连接失败：',
            loadFail: '无法连接插件后端：',
            footer: '配置保存在 DSH 主目录的 lan-proxy/state.json（仅当前用户可读）。启用后，子进程会继承 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NO_PROXY 与 NODE_USE_ENV_PROXY=1，并统一指向本插件的本机中继。',
          },
          en: {
            nav: 'Network proxy',
            title: 'Network proxy',
            subtitle: 'Force all outbound traffic from DeepSeek Harness (model requests, web search, plugin downloads, child processes) through the proxy configured below. DSH never reads or changes the Windows system proxy.',
            loading: 'Loading…',
            enable: 'Enable LAN proxy',
            enableHint: 'While on, all outbound traffic from the DSH process and its child processes uses this proxy; turning it off restores direct connections.',
            statusOn: 'Active',
            statusOff: 'Off',
            statusError: 'Failed to start',
            proxyTitle: 'Proxy server',
            proxyHint: 'HTTP / HTTPS describes the connection to the proxy server (HTTPS means TLS to the proxy); SOCKS5H resolves names on the proxy side.',
            protocol: 'Protocol',
            host: 'Server',
            hostPlaceholder: 'e.g. 192.168.1.10 or proxy.lan',
            port: 'Port',
            username: 'Username',
            password: 'Password',
            optional: 'Optional',
            socks4NoPassword: 'SOCKS4 has no password',
            socks4Hint: 'SOCKS4 only supports a user ID (put it in Username); hostname targets are sent as SOCKS4a.',
            protocolHint: 'HTTP / HTTPS describes the connection to the proxy server (HTTPS means TLS to the proxy); SOCKS5H resolves names on the proxy side.',
            noProxyTitle: 'Bypass list',
            noProxyHint: 'One hostname, IP or IPv4 range per line: 10.0.0.5, 10.0.0.5:8080, 10.0.0.0/8, .example.com; example.com also matches its subdomains; * bypasses everything. localhost / 127.0.0.1 / ::1 always bypass.',
            noProxyPlaceholder: 'One per line, e.g.\n10.0.0.0/8\n.internal.example.com',
            effectiveNoProxy: 'Effective bypass list',
            save: 'Save and apply',
            saving: 'Saving…',
            test: 'Test proxy',
            testing: 'Testing…',
            reload: 'Reload',
            saved: 'Saved and applied',
            toggledOn: 'Proxy enabled',
            toggledOff: 'Proxy disabled',
            testOk: 'Proxy connection OK',
            testFail: 'Proxy connection failed: ',
            loadFail: 'Cannot reach the plugin backend: ',
            footer: 'Settings are stored in lan-proxy/state.json under the DSH home directory (readable only by the current user). While enabled, child processes inherit HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NO_PROXY and NODE_USE_ENV_PROXY=1 pointing at this plugin\u2019s loopback relay.',
          },
        })
      }, 'proxy: locale')

      tr = ctx.locale.bind(NS)

      ctx.slots.inject('settings.section', function () {
        return ctx.slots.register({
          name: 'settings.section',
          id: 'proxy',
          order: 50,
          label: function () { return tr('nav') },
          locale: NS,
        }, SettingsPanel)
      })

      ctx.slots.inject('settings.section.icon', function () {
        return ctx.slots.register({ name: 'settings.section.icon', id: 'proxy' }, SectionIcon)
      })
    }

    module.exports = { apply: apply, inject: inject }
    return module.exports
  },
})
