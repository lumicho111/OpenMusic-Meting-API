import { expect, it } from 'vitest'
import { adminPageHandler } from './page.js'

it.each([
    ['info', 'badge-info', '信息'],
    ['warning', 'badge-warning', '警告'],
    ['error', 'badge-error', '错误'],
])('renders %s interface logs with the correct severity', async (level, badge, label) => {
    const html = adminPageHandler({ html: value => value })
    const body = html.match(/const loadApiLogs = async \(\) => \{([\s\S]*?)\n        \};/)[1]
    const tbody = { innerHTML: '' }
    const load = new Function('api', 'document', 'formatDate', 'return (async () => {' + body + '})()')
    await load(async () => ({ success: true, data: [{ level, category: 'fm_trace', code: 'FM_TENCENT_TRACE', status: 200 }] }),
        { getElementById: () => tbody }, () => '')
    expect(tbody.innerHTML).toContain('class="badge ' + badge + '">' + label + '</span>')
    expect(tbody.innerHTML).toContain('FM 跟踪')
})

it('shows each Cookie URL failure count in the admin list', () => {
    const html = adminPageHandler({ html: value => value })
    expect(html).toContain('URL 获取失败：')
    expect(html).toContain('cookie.urlErrorCount || 0')
    expect(html).toContain('cookie.tencentSliderCount || 0')
    expect(html).toContain('slider-error-count')
})

it('shows interface log categories and error codes', () => {
    const html = adminPageHandler({ html: value => value })
    expect(html).toContain('<th>分类</th>')
    expect(html).toContain('url_failover')
    expect(html).toContain('(log.code || \'-\')')
})

it('renders a Tencent verification prompt in Cookie management', () => {
    const html = adminPageHandler({ html: value => value })
    expect(html).toContain('id="tencentVerifyBanner"')
    expect(html).toContain('id="tencentVerifyModal"')
    expect(html).toContain('id="tencentVerifyImage"')
    expect(html).toContain('id="tencentVerifyRetry"')
    expect(html).not.toContain('旧记录未保存歌曲 ID')
    expect(html).toContain('id="tencentVerifyAccountSelect"')
    expect(html).toContain('id="tencentVerifyAccount"')
    expect(html).toContain('id="tencentVerifyIdentity"')
    expect(html).toContain('id="tencentVerifyCooldown"')
    expect(html).toContain('id="tencentVerifyModalAccount"')
    expect(html).not.toContain('id="tencentVerifyLink"')
})

it('keeps the Qishui verification iframe same-origin and capable for the official SDK', () => {
    // opaque origin 会让 bdms.js 的 localStorage / document.cookie 访问抛 SecurityError，
    // 也会让桥接请求拼出 "null/admin/…" 的相对地址，二次验证无法开始或提交。
    const html = adminPageHandler({ html: value => value })
    expect(html).toContain('id="qrVerifyIframe"')
    const sandbox = html.match(/<iframe id="qrVerifyIframe"[^>]*sandbox="([^"]*)"/)?.[1] || ''
    for (const token of ['allow-scripts', 'allow-same-origin', 'allow-forms', 'allow-popups', 'allow-popups-to-escape-sandbox']) {
        expect(sandbox.split(/\s+/)).toContain(token)
    }
    expect(html).not.toContain('sandbox="allow-scripts"></iframe>')
})

it('renders the daily data backup toggle enabled by default in admin settings', () => {
    const html = adminPageHandler({ html: value => value })
    expect(html).toContain('id="backupConfigSection"')
    expect(html).toContain('id="backupConfigForm"')
    expect(html).toContain('id="backupEnabled" aria-describedby="backupConfigHelp" checked')
    expect(html).toContain('/admin/config/backup')
})

it('formats interface logs with account notes, Chinese summaries, filtering, and HTML escaping', async () => {
    const html = adminPageHandler({ html: value => value })
    const body = html.match(/const loadApiLogs = async \(\) => \{([\s\S]*?)\n        \};/)[1]
    const tbody = { innerHTML: '' }
    const summaryEl = { textContent: '' }
    const hideRoutineEl = { checked: true }
    const elements = {
        apiLogsList: tbody,
        apiLogsSummary: summaryEl,
        apiLogHideRoutine: hideRoutineEl,
        apiLogLevelFilter: { value: '' },
        apiLogPlatformFilter: { value: '' },
        apiLogCategoryFilter: { value: '' },
        apiLogKeywordFilter: { value: '' },
    }
    const load = new Function('api', 'document', 'formatDate', 'return (async () => {' + body + '})()')
    await load(async () => ({
        success: true,
        data: [
            { level: 'info', category: 'fm_trace', code: 'FM_TENCENT_TRACE', platform: 'tencent', status: 200, error: '漫游成功' },
            { level: 'warning', category: 'url_failover', code: 'URL_EMPTY_RESULT', platform: 'netease', status: 200, error: '账号未返回播放链接' },
            { level: 'warning', category: 'url_failure', code: 'MUSIC_URL_UNAVAILABLE', platform: 'netease', cookieId: 'abc1234567890', cookieNote: '网易主号', status: 403, error: 'no url' },
            {
                level: 'warning',
                category: 'fm_trace',
                code: 'FM_TENCENT_TRACE',
                platform: 'tencent',
                cookieId: 'qq1234567890',
                cookieNote: 'QQ音乐扫码登录',
                status: 200,
                error: 'QQ FM selection {"event":"selection","switched":true,"reason":"preferred_fm_cooldown","identity":{"uin":"***7382"}}',
            },
            { level: 'error', category: 'upstream', code: 'INTERNAL_ERROR', platform: 'netease', status: 500, error: '<img src=x onerror=alert(1)>' },
        ],
    }), { getElementById: id => elements[id] || null }, () => '2026/12/3 17:00')

    expect(summaryEl.textContent).toContain('显示 3 / 共 5 条')
    expect(tbody.innerHTML).toContain('网易主号')
    expect(tbody.innerHTML).toContain('无可用播放地址')
    expect(tbody.innerHTML).toContain('跳过默认账号，改用 QQ音乐扫码登录 (***7382)')
    expect(tbody.innerHTML).toContain('<details class="api-log-details">')
    expect(tbody.innerHTML).not.toContain('URL_EMPTY_RESULT')
    expect(tbody.innerHTML).not.toContain('<img src=x')
    expect(tbody.innerHTML).toContain('&lt;img src=x onerror=alert(1)&gt;')
})
