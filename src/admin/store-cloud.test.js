import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, it, expect, vi } from 'vitest'
import { DataStore } from './store.js'

const dirs = []
const instances = []
const key = 'a'.repeat(64)
function instance(k = key) {
    const store = new DataStore()
    store.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openmusic-cloud-'))
    dirs.push(store.dataDir)
    instances.push(store)
    store.cloudStore = { endpoint: 'https://test.supabase.co/rest/v1/openmusic_state', secret: 'sb_secret_test', key: Buffer.from(k, 'hex'), revision: null }
    return store
}
function backend() {
    let row = null
    let fail = false
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
        if (fail) return new Response('unavailable', { status: 503 })
        const method = options.method
        if (method === 'GET') return Response.json(row ? [row] : [])
        if (method === 'POST' && row) return new Response('conflict', { status: 409 })
        if (method === 'PATCH' && (!row || new URL(url).searchParams.get('updated_at') !== 'eq.' + row.updated_at)) return Response.json([])
        row = { ...row, ...JSON.parse(options.body) }
        return Response.json([row])
    })
    return { get row() { return row }, set fail(value) { fail = value }, fetchMock }
}
afterEach(() => {
    for (const s of instances.splice(0)) { clearTimeout(s.flushTimer); clearTimeout(s.backupTimer); s.dirtyModules.clear() }
    vi.restoreAllMocks()
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})
it('persists encrypted credentials and restores after complete local data loss', async () => {
    const db = backend(), writer = instance()
    writer.initCookieEncryptionKey()
    const cookie = 'MUSIC_U=fake_test_cookie_123456'
    await writer.addCookie('netease', cookie, 'test', 'admin', true)
    const token = (await writer.createApiToken('test', ['rabbit:library:read'])).data
    expect(db.row.ciphertext).not.toContain(cookie)
    expect(db.row.ciphertext).not.toContain(token.token)
    const reader = instance()
    await reader.restoreCloudState()
    reader.initCookieEncryptionKey()
    await reader.loadFromFile()
    expect([...reader.cookies.values()][0].cookie).toBe(cookie)
    expect(reader.apiTokens.get(token.id).token).toBe(token.token)
    expect(reader.apiTokens.get(token.id).permissions).toEqual(['rabbit:library:read'])
    expect(reader.cookieEncryptionKey.equals(writer.cookieEncryptionKey)).toBe(true)
})
it('rejects incorrect keys and remote read failure without replacing saved data', async () => {
    const db = backend(), writer = instance()
    writer.initCookieEncryptionKey()
    await writer.persistCloudState()
    const original = db.row.ciphertext
    await expect(instance('b'.repeat(64)).restoreCloudState()).rejects.toThrow()
    db.fail = true
    await expect(instance().restoreCloudState()).rejects.toThrow('503')
    expect(db.row.ciphertext).toBe(original)
})
it('rejects stale writers and reports failed saves', async () => {
    const db = backend(), writer = instance()
    writer.initCookieEncryptionKey()
    await writer.persistCloudState()
    const stale = instance()
    await stale.restoreCloudState()
    await stale.loadFromFile()
    await writer.persistCloudState()
    const original = db.row.ciphertext
    await expect(stale.persistCloudState()).rejects.toThrow('conflict')
    db.fail = true
    await expect(writer.saveToFile(['apiTokens'])).rejects.toThrow('503')
    expect(writer.dirtyModules.has('apiTokens')).toBe(true)
    expect(db.row.ciphertext).toBe(original)
})
