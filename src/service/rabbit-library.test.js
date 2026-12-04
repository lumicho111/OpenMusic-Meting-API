import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import handler, { readLibrary } from './rabbit-library.js'
import store from '../admin/store.js'
import { request } from '../providers/netease/util.js'
vi.mock('../admin/store.js',()=>({default:{getCookies:vi.fn()}}))
vi.mock('../providers/netease/util.js',()=>({request:vi.fn()}))
const ne={id:'ne-1',isActive:true,isValid:true,cookie:'MUSIC_U=fixture',userInfo:{userId:42,nickname:'test'}}
const qq={id:'qq-1',isActive:true,isValid:true,cookie:'uin=123; qqmusic_key=fixture',userInfo:{userId:123}}
const app=new Hono().get('/rabbit/library',async(c,next)=>{c.set('tokenData',{id:c.req.header('X-Test-Token'),permissions:c.req.header('X-Test-Permission')==='yes'?['rabbit:library:read']:[]});await next()},handler)
const call=(query,token='library-test',permission=false)=>app.request('/rabbit/library?'+query,{headers:{'X-Test-Token':token,'X-Test-Permission':permission?'yes':'no'}})
const keys=['RABBIT_LIBRARY_TOKEN_ID','RABBIT_NETEASE_COOKIE_ID','RABBIT_TENCENT_COOKIE_ID']
const saved=Object.fromEntries(keys.map(k=>[k,process.env[k]]))
beforeEach(()=>{vi.clearAllMocks();process.env.RABBIT_LIBRARY_TOKEN_ID='library-test';delete process.env.RABBIT_NETEASE_COOKIE_ID;delete process.env.RABBIT_TENCENT_COOKIE_ID;store.getCookies.mockImplementation(s=>s==='netease'?[ne]:[qq])})
afterEach(()=>{vi.unstubAllGlobals();for(const k of keys){if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k]}})
describe('Rabbit read-only library',()=>{
 it('rejects ordinary tokens',async()=>{expect((await call('server=netease&type=profile','other')).status).toBe(403);expect(store.getCookies).not.toHaveBeenCalled()})
 it('fails closed when no token configured',async()=>{delete process.env.RABBIT_LIBRARY_TOKEN_ID;expect((await call('server=netease&type=profile')).status).toBe(403)})
 it('allows explicitly authorized token without environment ID',async()=>{delete process.env.RABBIT_LIBRARY_TOKEN_ID;expect((await call('server=netease&type=profile','new-token',true)).status).toBe(200)})
 it('honors optional environment restriction',async()=>{expect((await call('server=netease&type=profile','other',true)).status).toBe(403)})
 it('never returns credentials in profile',async()=>{const res=await call('server=netease&type=profile');expect(res.status).toBe(200);const body=await res.text();expect(body).toContain('test');expect(body).not.toContain('MUSIC_U')})
 it('requires account selection if multiple accounts configured',async()=>{store.getCookies.mockReturnValue([ne,{...ne,id:'other',isValid:false}]);expect((await call('server=netease&type=profile')).status).toBe(422)})
 it('does not fail over a selected expired account',async()=>{process.env.RABBIT_NETEASE_COOKIE_ID='ne-1';store.getCookies.mockReturnValue([{...ne,isValid:false},{...ne,id:'other'}]);expect((await call('server=netease&type=profile')).status).toBe(422)})
 it('rejects unsupported QQ recent history',async()=>{expect((await call('server=tencent&type=recent')).status).toBe(501)})
 it('rejects invalid pagination',async()=>{expect((await call('server=netease&type=liked&limit=101')).status).toBe(400)})
 it('reads real upstream likes and converts duration to seconds',async()=>{request.mockResolvedValueOnce({code:200,ids:[1]}).mockResolvedValueOnce({code:200,songs:[{id:1,name:'Track',ar:[{name:'Artist'}],dt:180000}]});const r=await readLibrary('liked','netease',ne);expect(r.items[0]).toMatchObject({id:'1',title:'Track',duration:180})})
 it('returns upstream schema errors rather than false empty results',async()=>{request.mockResolvedValueOnce({code:200});expect((await call('server=netease&type=recent')).status).toBe(502)})
 it('preserves QQ MID and numeric ID separately',async()=>{vi.stubGlobal('fetch',vi.fn(async()=>new Response(JSON.stringify({code:0,data:{totalsong:1,songlist:[{data:{songmid:'mid123',songid:999,songname:'Track',interval:180}}]}}))));const r=await readLibrary('liked','tencent',qq);expect(r.items[0]).toMatchObject({id:'mid123',numericId:'999',duration:180})})
 it('uses a distinct chart detail endpoint',async()=>{const fetcher=vi.fn(async()=>new Response(JSON.stringify({code:0,req:{code:0,data:{songInfoList:[],data:{totalNum:0}}}})));vi.stubGlobal('fetch',fetcher);await readLibrary('chart_detail','tencent',{...qq,chartId:'4'});const body=JSON.parse(new URL(fetcher.mock.calls[0][0]).searchParams.get('data'));expect(body.req.method).toBe('GetDetail');expect(body.req.param.topId).toBe(4)})
})
