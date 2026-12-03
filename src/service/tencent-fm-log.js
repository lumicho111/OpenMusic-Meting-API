import store from '../admin/store.js'

const FM_REASON_LABELS = {
    preferred_selected: '命中默认 FM 账号',
    explicit_cookie: '使用请求自带 Cookie',
    no_preference: '未指定默认 FM 账号',
    preferred_missing: '默认 FM 账号不存在',
    preferred_platform_mismatch: '默认 FM 账号平台不匹配',
    preferred_inactive: '默认 FM 账号已禁用',
    preferred_invalid: '默认 FM 账号已失效',
    preferred_slider_cooldown: '默认 FM 账号滑块冷却中',
    preferred_fm_cooldown: '默认 FM 账号 FM 冷却中',
    preferred_not_selected: '未选中默认 FM 账号',
    empty_result: '返回空歌单',
    MUSIC_ACCOUNT_INVALID: '登录态已过期',
    UPSTREAM_TIMEOUT: '上游请求超时',
    UPSTREAM_REQUEST_FAILED: '上游请求失败',
}

const parseIdentity = (cookie = '', userInfo = {}) => {
    const fields = {}
    for (const item of cookie.split(';')) {
        const index = item.indexOf('=')
        if (index > 0) fields[item.slice(0, index).trim()] = item.slice(index + 1).trim()
    }
    const normalize = value => String(value || '').replace(/^o/, '')
    const mask = value => {
        const id = normalize(value)
        return id ? `***${id.length > 4 && /^\d+$/.test(id) ? id.slice(-4) : ''}` : ''
    }
    const ids = [fields.uin, fields.wxuin, fields.qqmusic_uin, fields.str_musicid, userInfo?.userId]
        .map(normalize).filter(Boolean)
    return {
        uin: mask(fields.uin),
        wxuin: mask(fields.wxuin),
        qqmusicUin: mask(fields.qqmusic_uin),
        musicId: mask(fields.str_musicid),
        userId: mask(userInfo?.userId),
        consistent: ids.length > 1 ? new Set(ids).size === 1 : null,
        loginType: /^\d{1,2}$/.test(fields.tmeLoginType || '') ? fields.tmeLoginType : '',
        hasAuthKey: Boolean(fields.qqmusic_key || fields.qm_keyst),
    }
}

const accountState = account => account ? {
    isActive: account.isActive,
    isValid: account.isValid,
    validatedAt: account.validatedAt || 0,
    updatedAt: account.updatedAt || 0,
    fmCooldownUntil: account.fmCooldownUntil || 0,
    tencentCooldownUntil: account.tencentCooldownUntil || 0,
    identity: parseIdentity(account.cookie, account.userInfo),
} : null

const formatAccountLabel = (account, identity) => {
    const note = String(account?.note || '').trim()
    const tail = identity?.uin || identity?.userId || ''
    if (note && tail) return `${note} (${tail})`
    return note || tail || account?.id || '无可用账号'
}

const formatTencentFmSummary = (diagnostic, account) => {
    const label = diagnostic.source === 'explicit'
        ? `自带 Cookie${diagnostic.identity?.uin ? ` (${diagnostic.identity.uin})` : ''}`
        : formatAccountLabel(account, diagnostic.identity)
    const reasonText = FM_REASON_LABELS[diagnostic.reason] || diagnostic.reason || ''
    if (diagnostic.event === 'success') {
        const prefix = diagnostic.switched
            ? `已切号漫游成功（第 ${diagnostic.attempt || 1} 次尝试）`
            : diagnostic.refreshed
                ? '自动续期后漫游成功'
                : '漫游成功'
        return `${prefix} · ${label} · 返回 ${diagnostic.songCount || 0} 首 · ${diagnostic.elapsedMs || 0}ms`
    }
    if (diagnostic.event === 'selection') {
        if (!account) return `无可用 FM 账号 · 原因：${reasonText || '暂无可用账号'}`
        if (diagnostic.switched) return `跳过默认账号，改用 ${label} · 原因：${reasonText}`
        return `选用 ${label} · ${reasonText}`
    }
    if (diagnostic.event === 'empty') {
        return `漫游返回空歌单 · ${label}（第 ${diagnostic.attempt || 1} 次尝试）`
    }
    if (diagnostic.event === 'error') {
        const refreshTip = diagnostic.refreshError ? `（自动续期失败：${diagnostic.refreshError}）` : ''
        return `漫游失败 · ${label} · 原因：${reasonText || '未知错误'}${refreshTip}`
    }
    return `QQ 漫游事件 ${diagnostic.event} · ${label}`
}

export const createTencentFmLogger = (ctx, explicitCookie, recordLog) => {
    const preferredCookieId = store.getFmPriorityCookieId('tencent') || ''
    const preferred = preferredCookieId ? store.getCookie(preferredCookieId) : null
    const preferredState = accountState(preferred)
    const traceId = store.generateId()
    const startedAt = Date.now()
    const source = explicitCookie ? 'explicit' : 'stored'
    let initialCookieId = ''
    const selectionReason = selected => {
        if (explicitCookie) return 'explicit_cookie'
        if (!preferredCookieId) return 'no_preference'
        if (selected?.id === preferredCookieId) return 'preferred_selected'
        if (!preferred) return 'preferred_missing'
        if (preferred.platform !== 'tencent') return 'preferred_platform_mismatch'
        if (!preferred.isActive) return 'preferred_inactive'
        if (preferred.isValid === false) return 'preferred_invalid'
        if (Number(preferred.tencentCooldownUntil) > startedAt) return 'preferred_slider_cooldown'
        if (Number(preferred.fmCooldownUntil) > startedAt) return 'preferred_fm_cooldown'
        return 'preferred_not_selected'
    }
    return async (event, account, details = {}) => {
        if (event === 'selection') initialCookieId = account?.id || ''
        const diagnostic = {
            traceId, event, source, preferredCookieId, preferredState, initialCookieId,
            cookieId: account?.id || '',
            switched: !explicitCookie && Boolean(account && (
                (preferredCookieId && account.id !== preferredCookieId)
                || (initialCookieId && account.id !== initialCookieId)
            )),
            identity: parseIdentity(explicitCookie || account?.cookie, account?.userInfo),
            accountState: accountState(account),
            elapsedMs: Date.now() - startedAt,
            ...(event === 'selection' ? { reason: selectionReason(account) } : {}),
            ...details,
        }
        console.info('[Meting][QQ-FM]', JSON.stringify(diagnostic))
        // 正常命中默认账号时的前置 selection 不再单独刷入接口日志，由随后的 success/error/empty 承载完整轨迹
        if (event === 'selection' && !diagnostic.switched && Boolean(account)) {
            return
        }
        await recordLog({
            method: ctx.req.method || 'GET',
            path: ctx.req.path || '/api',
            platform: 'tencent',
            category: 'fm_trace',
            status: 200,
            level: ['error', 'empty'].includes(event) || diagnostic.switched ? 'warning' : 'info',
            code: 'FM_TENCENT_TRACE',
            ...diagnostic,
            // 后台展示人类可读的中文摘要，技术字段保留在日志对象中按需展开
            error: formatTencentFmSummary(diagnostic, account),
        })
    }
}
