import { afterEach, describe, expect, it, vi } from 'vitest'
import { mapTencentMembership, validateTencentCookie } from './cookie-validator.js'
import * as qrLogin from '../providers/tencent/qr_login.js'

describe('QQ 音乐会员权益映射', () => {
  it('会员结束时间已过时不应继续识别为 SVIP', () => {
    expect(mapTencentMembership({ svip: 1, svip_end_time: 1_700_000_000 }, 1_800_000_000)).toEqual({
      isVip: false,
      isSvip: false,
      vipType: 0,
    })
  })

  it('支持毫秒时间戳并保留仍有效的 SVIP', () => {
    expect(mapTencentMembership({ svip: 1, svip_end_time: 1_900_000_000_000 }, 1_800_000_000)).toEqual({
      isVip: true,
      isSvip: true,
      vipType: 2,
    })
  })

  it('读取嵌套的 SVIP 结束时间，过期后只保留普通 VIP', () => {
    expect(mapTencentMembership({ svip: 1, identity: { SVipEndTime: 1_700_000_000, vip: 1 } }, 1_800_000_000)).toEqual({
      isVip: true,
      isSvip: false,
      vipType: 1,
    })
  })

  it('解析 QQ 实际返回的日期字符串 HugeVipEnd', () => {
    expect(mapTencentMembership({ svip: 1, identity: { HugeVip: 0, HugeVipEnd: '2026-09-14 07:58:20', vip: 1 } }, Date.parse('2026-09-18T00:00:00+08:00') / 1000)).toEqual({
      isVip: true,
      isSvip: false,
      vipType: 1,
    })
  })
})

describe('QQ 音乐 Cookie 登录态校验', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('GetUserInfo 返回 500003 且非 VIP 时，通过 get_radio_track 识别已过期的 musickey', async () => {
    vi.spyOn(qrLogin, 'getVipLoginInfo').mockResolvedValue({ code: 0, data: { identity: { vip: 0 }, svip: 0 } })
    const fetchMock = vi.fn(async (input) => {
      const url = new URL(input)
      const payload = JSON.parse(url.searchParams.get('data'))
      if (payload.req_0) {
        return { json: async () => ({ req_0: { code: 500003, subcode: 860100005 } }) }
      }
      expect(payload.radio.method).toBe('get_radio_track')
      expect(payload.comm.authst).toBe('EXPIRED_KEY==')
      return { json: async () => ({ radio: { code: 1000 } }) }
    })
    vi.stubGlobal('fetch', fetchMock)

    const res = await validateTencentCookie('uin=o10001; qqmusic_key=EXPIRED_KEY==')
    expect(res).toEqual({ valid: false, error: 'Cookie已过期，请重新获取', userInfo: null })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('GetUserInfo 返回 500003 且非 VIP 但 get_radio_track 返回 0 时判定有效', async () => {
    vi.spyOn(qrLogin, 'getVipLoginInfo').mockResolvedValue({ code: 0, data: { identity: { vip: 0 }, svip: 0 } })
    const fetchMock = vi.fn(async (input) => {
      const payload = JSON.parse(new URL(input).searchParams.get('data'))
      if (payload.req_0) return { json: async () => ({ req_0: { code: 500003 } }) }
      return { json: async () => ({ radio: { code: 0, data: { tracks: [] } } }) }
    })
    vi.stubGlobal('fetch', fetchMock)

    const res = await validateTencentCookie('uin=o10002; qqmusic_key=VALID_KEY')
    expect(res.valid).toBe(true)
    expect(res.userInfo).toMatchObject({ userId: 'o10002', isVip: false, canPlayVip: false })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('有效 VIP 账号直接通过会员校验，不额外请求 get_radio_track', async () => {
    vi.spyOn(qrLogin, 'getVipLoginInfo').mockResolvedValue({ code: 0, data: { identity: { vip: 1 }, svip: 0 } })
    const fetchMock = vi.fn(async () => ({ json: async () => ({ req_0: { code: 500003 } }) }))
    vi.stubGlobal('fetch', fetchMock)

    const res = await validateTencentCookie('uin=o10003; qqmusic_key=VIP_KEY')
    expect(res.valid).toBe(true)
    expect(res.userInfo).toMatchObject({ userId: 'o10003', isVip: true, canPlayVip: true })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
