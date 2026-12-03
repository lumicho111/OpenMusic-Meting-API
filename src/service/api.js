import Providers from "../providers/index.js"
import { format as lyricFormat, get_url } from "../util.js"
import { wrapQishuiPlayPayload } from "../providers/qishui/audio.js"
import store, { selectRequestCookie } from "../admin/store.js"
import { isValidQuality, getQualityName, buildUrlPayload } from "../quality.js"
import { resolveQishuiSignerUrl } from './qishui-signer-config.js'
import config from '../config.js'
import { fetchAuxiliaryLoudness, needsStandardLoudnessUrl, shouldFetchAuxiliaryLoudness } from './loudness.js'
import { resolveLoudnessServiceUrl } from './loudness-config.js'
import { parseNeteasePagination } from './netease-pagination.js'
import { musicFailure } from './music-errors.js'
import { createTencentFmLogger } from './tencent-fm-log.js'
import cookieMonitor from '../admin/cookie-monitor.js'

const MAX_URL_FAILOVER_RETRIES = 3
const tencentFmQueues = new Map()

const runTencentFmSerialized = async (cookieId, task) => {
    if (!cookieId) return await task()
    const previous = tencentFmQueues.get(cookieId) || Promise.resolve()
    let release
    const current = new Promise(resolve => { release = resolve })
    const chain = previous.then(() => current)
    tencentFmQueues.set(cookieId, chain)
    try {
        await previous
        return await task()
    } finally {
        release()
        if (tencentFmQueues.get(cookieId) === chain) {
            tencentFmQueues.delete(cookieId)
        }
    }
}

const hasTencentRefreshCredentials = (cookieRecord) => {
    if (!cookieRecord || cookieRecord.platform !== 'tencent') return false
    if (cookieRecord.refreshToken) return true
    const raw = String(cookieRecord.cookie || '')
    return /(?:^|;\s*)(?:refresh_key|psrf_qqrefresh_token|refresh_token)=[^;\s]+/.test(raw)
}

const recordApiLog = async (log) => {
    try {
        await store.addApiLog(log)
    } catch (error) {
        console.warn('[Meting] 接口日志写入失败', error?.message || error)
    }
}
import { getStructuredLyrics } from './structured-lyrics.js'
export default async (ctx) => {

    const p = new Providers()

    const query = ctx.req.query()
    const server = query.server || 'netease'
    const type = query.type || 'playlist'
    const id = query.id || '6907557348'
    const quality = query.quality?.toLowerCase()
    const wantRedirect = query.redirect === '1' || query.redirect === 'true'
    const explicitCookie = String(ctx.req.header('X-OpenMusic-Cookie') || '').trim()
    const fmUrl = type === 'url' && query.fm === '1' && !explicitCookie

    if (type === 'lrc' && query.format === 'json' && !/^[a-z0-9_-]{1,256}$/i.test(id)) {
        return ctx.json({ error: 'invalid lyric id', code: 'INVALID_LYRIC_ID' }, 400)
    }

    if (!p.get_provider_list().includes(server) || !p.get(server).support_type.includes(type)) {
        ctx.status(400)
        return ctx.json({ status: 400, message: 'server 参数不合法', param: { server, type, id } })
    }

    if (!isValidQuality(server, quality)) {
        ctx.status(400)
        return ctx.json({ status: 400, message: 'quality 参数不合法', param: { server, quality } })
    }

    const pagination = parseNeteasePagination(query, server, type)
    if (pagination === null) {
        ctx.status(400)
        return ctx.json({ status: 400, message: '分页参数不合法：limit 为 1-100，page 从 1 开始，offset 从 0 开始' })
    }

    let cookie = explicitCookie
    let storedCookie = null

    // 显式 Cookie 始终优先；没有显式 Cookie 时才应用 FM 优先账号策略。
    if (!explicitCookie) {
        if (type === 'fm') {
            storedCookie = store.getActiveCookieForFm(server)
        } else if (type === 'url') {
            storedCookie = store.getActiveCookieForQuality(server, quality || 'standard', query.fm === '1')
        } else {
            storedCookie = store.getActiveCookie(server)
        }
    }

    cookie = selectRequestCookie(explicitCookie, storedCookie)
    const logTencentFm = server === 'tencent' && type === 'fm'
        ? createTencentFmLogger(ctx, explicitCookie, recordApiLog)
        : null
    if (logTencentFm) await logTencentFm('selection', storedCookie)
    ctx.set?.('apiLogContext', { platform: server, cookieId: storedCookie?.id || '', requestType: type, songId: id, quality: quality || '' })
    if (type === 'url' && !explicitCookie && !storedCookie) {
        ctx.status(503)
        return ctx.json({ success: false, error: '音源暂无可用账号，请稍后重试', code: 'MUSIC_ACCOUNT_UNAVAILABLE' })
    }

    const signerUrl = server === 'qishui' ? resolveQishuiSignerUrl(store.getQishuiSignerUrl()) : ''
    if (server === 'qishui' && type === 'url') {
        console.log('[Meting] qishui signer config', JSON.stringify({
            configured: Boolean(signerUrl),
            source: store.getQishuiSignerUrl() ? 'admin' : (process.env.QISHUI_SIGNER_URL ? 'env' : 'none'),
        }))
    }
    const requiresSvip = type === 'url' && Boolean(quality) && store.isQualityRequiresSvip(quality, server)
    // QQ 高音质先换 SVIP 尝试目标档位，候选账号尝试结束后才允许降级
    const strictQuality = server === 'tencent' && requiresSvip && Boolean(storedCookie)
        && !config.OVERSEAS && !id.includes(',')
    const qualityOptions = strictQuality ? { strictQuality: true } : {}
    let data
    let initialRequestError = null
    const pendingApiLogs = []
    const flushPendingApiLogs = async () => {
        for (const log of pendingApiLogs.splice(0)) await recordApiLog(log)
    }
    if (type === 'fm' && !explicitCookie) {
        if (!storedCookie) {
            ctx.status(503)
            return ctx.json({ success: false, error: '音源暂无可用账号，请稍后重试', code: 'MUSIC_ACCOUNT_UNAVAILABLE' })
        }
        const attemptedIds = []
        let fmFailure = null
        let hadEmptyResult = false
        let currentCookie = storedCookie
        const attemptFmCookie = async (candidate) => {
            let activeCookie = (server === 'tencent' && store.getCookie?.(candidate.id)) || candidate
            let refreshed = false
            try {
                const tracks = await p.get(server).handle(type, id, activeCookie.cookie, { quality, signerUrl, ...pagination })
                return { ok: true, data: tracks, cookie: activeCookie, refreshed }
            } catch (error) {
                const failure = musicFailure(error, server)
                if (server === 'tencent' && failure.code === 'MUSIC_ACCOUNT_INVALID' && hasTencentRefreshCredentials(activeCookie)) {
                    const refreshResult = await cookieMonitor.refreshTencentCookie(activeCookie, { reason: 'FM 请求鉴权失效自动续期' })
                    if (refreshResult?.success) {
                        activeCookie = store.getCookie?.(activeCookie.id)
                            || (refreshResult.cookie ? { ...activeCookie, cookie: refreshResult.cookie } : activeCookie)
                        refreshed = true
                        try {
                            const retriedTracks = await p.get(server).handle(type, id, activeCookie.cookie, { quality, signerUrl, ...pagination })
                            return { ok: true, data: retriedTracks, cookie: activeCookie, refreshed }
                        } catch (retryError) {
                            return { ok: false, error: retryError, cookie: activeCookie, refreshed }
                        }
                    }
                    return { ok: false, error, cookie: activeCookie, refreshed: false, refreshError: refreshResult?.error || '' }
                }
                return { ok: false, error, cookie: activeCookie, refreshed: false }
            }
        }
        while (currentCookie) {
            attemptedIds.push(currentCookie.id)
            const outcome = server === 'tencent'
                ? await runTencentFmSerialized(currentCookie.id, () => attemptFmCookie(currentCookie))
                : await attemptFmCookie(currentCookie)
            const activeCookie = outcome.cookie || currentCookie
            if (outcome.ok) {
                data = outcome.data
                if (Array.isArray(data) && data.length) {
                    storedCookie = activeCookie
                    cookie = activeCookie.cookie
                    ctx.set?.('apiLogContext', { platform: server, cookieId: activeCookie.id, requestType: type, songId: id })
                    await store.recordCookieRequestSuccess(activeCookie.id)
                    await store.recordCookieFmSuccess(activeCookie.id)
                    if (logTencentFm) await logTencentFm('success', activeCookie, {
                        attempt: attemptedIds.length,
                        attemptedCookieIds: [...attemptedIds],
                        songCount: data.length,
                        songIds: data.slice(0, 5).map(song => String(song.id || song.songmid || '')),
                        ...(outcome.refreshed ? { refreshed: true } : {}),
                    })
                    break
                }
                hadEmptyResult = true
                await store.recordCookieFmFailure(activeCookie.id)
                if (logTencentFm) await logTencentFm('empty', activeCookie, {
                    attempt: attemptedIds.length, reason: 'empty_result',
                    ...(outcome.refreshed ? { refreshed: true } : {}),
                })
                pendingApiLogs.push({
                    method: ctx.req.method,
                    path: ctx.req.path,
                    status: 200,
                    level: 'warning',
                    code: 'FM_EMPTY_RESULT',
                    platform: server,
                    cookieId: activeCookie.id,
                    preferred: attemptedIds.length === 1,
                    error: 'FM 账号返回空列表',
                })
            } else {
                fmFailure = musicFailure(outcome.error, server)
                await store.recordCookieFmFailure(activeCookie.id)
                if (logTencentFm) await logTencentFm('error', activeCookie, {
                    attempt: attemptedIds.length,
                    reason: fmFailure.code,
                    ...(outcome.refreshed ? { refreshed: true } : {}),
                    ...(outcome.refreshError ? { refreshError: outcome.refreshError } : {}),
                })
                pendingApiLogs.push({
                    method: ctx.req.method,
                    path: ctx.req.path,
                    status: fmFailure.status,
                    level: 'warning',
                    code: fmFailure.code,
                    platform: server,
                    cookieId: activeCookie.id,
                    preferred: attemptedIds.length === 1,
                    error: outcome.refreshError ? `${fmFailure.error}（自动续期失败：${outcome.refreshError}）` : fmFailure.error,
                })
            }
            try {
                currentCookie = store.getFallbackCookieForFm(server, attemptedIds)
            } catch (error) {
                pendingApiLogs.push({
                    method: ctx.req.method,
                    path: ctx.req.path,
                    status: 200,
                    level: 'error',
                    code: 'FM_FAILOVER_FAILED',
                    platform: server,
                    error: error?.message || 'FM 账号分流失败',
                })
                currentCookie = null
            }
            if (logTencentFm) await flushPendingApiLogs()
        }
        data = Array.isArray(data) ? data : []
        if (!data.length) await flushPendingApiLogs()
        if (!data.length && fmFailure && !hadEmptyResult) {
            if (fmFailure.code === 'MUSIC_ACCOUNT_INVALID') {
                ctx.status(503)
                return ctx.json({ success: false, code: 'MUSIC_ACCOUNT_UNAVAILABLE', error: '音源暂无可用账号，请稍后重试' })
            }
            const { status, ...failure } = fmFailure
            ctx.status(status)
            return ctx.json(failure)
        }
    } else {
        try {
            data = await p.get(server).handle(type, id, cookie, { quality, signerUrl, ...pagination, ...qualityOptions })
            if (logTencentFm) await logTencentFm(Array.isArray(data) && data.length ? 'success' : 'empty', null, {
                attempt: 1,
                songCount: Array.isArray(data) ? data.length : 0,
                songIds: Array.isArray(data) ? data.slice(0, 5).map(song => String(song.id || song.songmid || '')) : [],
            })
        } catch (error) {
        if (type === 'lrc' && query.format === 'json' && ['netease', 'tencent', 'kugou'].includes(server)) {
            console.warn(`[Lyrics] ${server} ordinary lyric unavailable, trying word timing`)
            return ctx.json(await getStructuredLyrics(server, id, cookie, {}))
        }
        if (type === 'url') {
            initialRequestError = error
            data = null
        } else if (type === 'fm') {
            const { status, ...failure } = musicFailure(error, server)
            if (logTencentFm) await logTencentFm('error', null, { attempt: 1, reason: failure.code })
            await recordApiLog({
                method: ctx.req.method,
                path: ctx.req.path,
                status,
                level: 'warning',
                code: 'FM_EXPLICIT_ACCOUNT_FAILED',
                platform: server,
                error: failure.error,
            })
            ctx.status(status)
            return ctx.json(failure)
        } else {
            if ((!requiresSvip && !fmUrl && !(server === 'tencent' && type === 'url')) || !storedCookie) throw error
        }
        }
    }

    if (type === 'url') {
        // 兼容旧返回：纯字符串 URL
        let payload = typeof data === 'string'
            ? buildUrlPayload(data, quality || 'standard', quality || 'standard', server)
            : data

        let url = payload?.url || ''
        let hadUrlResponse = initialRequestError === null
        let urlFailure = initialRequestError ? musicFailure(initialRequestError, server) : null
        let failoverAttempted = false
        let urlTriedCount = storedCookie ? 1 : 0
        const downgradeCandidates = []
        if (!url && storedCookie) {
            const attemptedIds = []
            const attemptedCookies = new Set()
            let failoverRetries = 0
            while (!url && storedCookie) {
                attemptedIds.push(storedCookie.id)
                urlTriedCount = attemptedIds.length
                attemptedCookies.add(cookie)
                if (strictQuality && !payload?.verificationRequired) downgradeCandidates.push(storedCookie)
                if (!payload?.qualityUnavailable) {
                    await store.recordCookieUrlFailure(storedCookie.id, id, Boolean(payload?.verificationRequired))
                    // 普通空链重试不再逐账号刷屏，由最终失败汇总统一记录；滑块验证与请求异常仍单独保留
                    if (payload?.verificationRequired || initialRequestError) {
                        pendingApiLogs.push({
                            method: ctx.req.method,
                            path: ctx.req.path,
                            status: 200,
                            level: 'warning',
                            code: payload?.verificationRequired ? 'URL_VERIFICATION_REQUIRED' : 'URL_ACCOUNT_FAILED',
                            platform: server,
                            cookieId: storedCookie.id,
                            songId: id,
                            error: payload?.verificationRequired
                                ? `账号需要验证（歌曲 ${id}）`
                                : (initialRequestError?.message || `账号取链请求失败（歌曲 ${id}）`),
                        })
                    }
                }
                initialRequestError = null
                if (failoverRetries >= MAX_URL_FAILOVER_RETRIES) break
                failoverRetries += 1
                let fallbackCookie = null
                try {
                    fallbackCookie = store.getFallbackCookieForQuality(server, quality || 'standard', attemptedIds)
                } catch (error) {
                    pendingApiLogs.push({
                        method: ctx.req.method,
                        path: ctx.req.path,
                        status: 200,
                        level: 'error',
                        code: 'URL_FAILOVER_FAILED',
                        platform: server,
                        songId: id,
                        error: error?.message || '歌曲链接账号分流失败',
                    })
                }
                if (!fallbackCookie || attemptedCookies.has(fallbackCookie.cookie)) break
                failoverAttempted = true
                storedCookie = fallbackCookie
                cookie = fallbackCookie.cookie
                ctx.set?.('apiLogContext', { platform: server, cookieId: fallbackCookie.id, requestType: type, songId: id, quality: quality || '' })
                data = null
                try {
                    data = await p.get(server).handle(type, id, cookie, { quality, signerUrl, ...qualityOptions })
                    hadUrlResponse = true
                } catch (error) {
                    urlFailure = musicFailure(error, server)
                    pendingApiLogs.push({
                        method: ctx.req.method,
                        path: ctx.req.path,
                        status: 200,
                        level: 'warning',
                        code: 'URL_ACCOUNT_FAILED',
                        platform: server,
                        cookieId: fallbackCookie.id,
                        songId: id,
                        error: error?.message || '账号取链请求失败',
                    })
                }
                payload = typeof data === 'string'
                    ? buildUrlPayload(data, quality || 'standard', quality || 'standard', server)
                    : data
                url = payload?.url || ''
            }
        }
        if (!url && strictQuality) {
            for (const candidate of downgradeCandidates) {
                if (candidate.isActive === false || candidate.isValid === false
                    || Number(candidate.tencentCooldownUntil) > Date.now()) continue
                storedCookie = candidate
                cookie = candidate.cookie
                ctx.set?.('apiLogContext', { platform: server, cookieId: candidate.id, requestType: type, songId: id, quality: quality || '' })
                payload = null
                try {
                    payload = await p.get(server).handle(type, id, cookie, { quality, signerUrl })
                    hadUrlResponse = true
                    url = payload?.url || ''
                    if (url) break
                    await store.recordCookieUrlFailure(candidate.id, id, Boolean(payload?.verificationRequired))
                } catch (error) {
                    urlFailure = musicFailure(error, server)
                    await store.recordCookieUrlFailure(candidate.id, id, false)
                    pendingApiLogs.push({
                        method: ctx.req.method, path: ctx.req.path, status: 200,
                        level: 'warning', code: 'URL_ACCOUNT_FAILED', platform: server,
                        cookieId: candidate.id, songId: id, error: error?.message || '账号取链请求失败',
                    })
                }
            }
        }
        if (!url) {
            await flushPendingApiLogs()
            if (!hadUrlResponse && urlFailure && !failoverAttempted) {
                const { status, ...failure } = urlFailure
                ctx.status(status)
                return ctx.json(failure)
            }
            console.warn('[Meting] no url', JSON.stringify({
                server,
                type,
                id,
                requestedQuality: quality || 'standard',
                hasActiveCookie: Boolean(cookie),
                cookieValid: storedCookie?.isValid !== false,
                cookieVip: Boolean(storedCookie?.userInfo?.canPlayVip),
                cookieSvip: Boolean(storedCookie?.userInfo?.canPlaySvip),
            }))
            const verification = payload?.verificationRequired === true
            ctx.set?.('apiLogContext', {
                platform: server,
                cookieId: storedCookie?.id || '',
                requestType: type,
                songId: id,
                quality: quality || 'standard',
                triedCount: urlTriedCount,
                summary: verification
                    ? `账号需要验证，暂无法获取播放地址（歌曲 ${id}）`
                    : `无可用播放地址（歌曲 ${id}，音质 ${quality || 'standard'}${urlTriedCount > 1 ? `，已尝试 ${urlTriedCount} 个账号` : ''}，可能无版权或需单独购买）`,
            })
            ctx.status(verification ? 422 : 403)
            return ctx.json({ success: false, error: 'no url', code: verification ? 'MUSIC_VERIFICATION_REQUIRED' : 'MUSIC_URL_UNAVAILABLE' })
        }
        if (server === 'qishui' && payload?.auth) {
            const wrapped = wrapQishuiPlayPayload(ctx, payload)
            url = wrapped.url || url
            payload.url = url
        }
        if (url.startsWith('@')) {
            if (storedCookie) await store.recordCookieRequestSuccess(storedCookie.id)
            return ctx.text(url)
        }
        if (storedCookie) await store.recordCookieRequestSuccess(storedCookie.id)
        if (server === 'tencent' && storedCookie) await store.recordCookieUrlSuccess(storedCookie.id)

        const loudnessServiceUrl = resolveLoudnessServiceUrl(store.getLoudnessServiceUrl(), config.LOUDNESS_SERVICE_URL)
        if (shouldFetchAuxiliaryLoudness(loudnessServiceUrl, wantRedirect)) {
            let loudnessAudioUrl = url
            if (needsStandardLoudnessUrl(quality)) {
                try {
                    const standardData = await p.get(server).handle('url', id, cookie, { quality: 'standard', signerUrl })
                    if (server === 'tencent' && storedCookie && standardData?.verificationRequired) {
                        await store.recordCookieUrlFailure(storedCookie.id, id, true)
                    }
                    const standardPayload = typeof standardData === 'string'
                        ? buildUrlPayload(standardData, 'standard', 'standard', server)
                        : standardData
                    loudnessAudioUrl = standardPayload?.url || ''
                    if (server === 'qishui' && standardPayload?.auth && loudnessAudioUrl) {
                        loudnessAudioUrl = wrapQishuiPlayPayload(ctx, { ...standardPayload, url: loudnessAudioUrl }).url || loudnessAudioUrl
                    }
                } catch (error) {
                    loudnessAudioUrl = ''
                    console.warn('[Meting] standard loudness URL skipped:', error?.message || error)
                }
            }
            const auxiliaryLoudness = await fetchAuxiliaryLoudness({
                serviceUrl: loudnessServiceUrl,
                audioUrl: loudnessAudioUrl,
                songId: id,
            })
            if (auxiliaryLoudness) payload.loudness = auxiliaryLoudness
        }

        // 默认 JSON：url + 实际音质；redirect=1 时 302，兼容 Meting 等播放器
        if (wantRedirect) {
            return ctx.redirect(url)
        }

        return ctx.json({
            url,
            quality: getQualityName(payload.quality || quality || 'standard', server),
            duration: payload.duration,
            loudness: payload.loudness || null,
        })
    }

    if (storedCookie && type !== 'fm' && type !== 'url') {
        await store.recordCookieRequestSuccess(storedCookie.id)
    }

    if (type === 'pic') {
        return ctx.redirect(data)
    }

    if (type === 'lrc') {
        if (query.format === 'json') return ctx.json(await getStructuredLyrics(server, id, cookie, data))
        return ctx.text(lyricFormat(data.lyric, data.tlyric || ''))
    }


    return ctx.json(data.map(x => {
        for (let i of ['url', 'pic', 'lrc']) {
            const _ = String(x[i])
            if (!_.startsWith('@') && !_.startsWith('http') && _.length > 0) {
                const qualityParam = i === 'url' && quality ? `&quality=${quality}` : ''
                const fmParam = i === 'url' && type === 'fm' ? '&fm=1' : ''
                const redirectParam = i === 'url' ? '&redirect=1' : ''
                let linkType = i
                if (i === 'url') {
                    if (type === 'search_playlist') linkType = 'playlist'
                    else if (type === 'dj_hot' || type === 'dj_detail' || type === 'search_dj') linkType = 'dj'
                }
                x[i] = `${get_url(ctx)}?server=${server}&type=${linkType}&id=${_}${qualityParam}${fmParam}${redirectParam}`
            }
        }
        return x
    }))
}
