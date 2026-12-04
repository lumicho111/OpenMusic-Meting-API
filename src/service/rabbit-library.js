// Rabbit Float private, read-only library extension. Existing /api remains unchanged.
// Reference: guohuiyuan/music-lib qq/user_playlist.go; native NetEase API conventions.
import { timingSafeEqual } from 'node:crypto'
import store from '../admin/store.js'
import { request as neteaseRequest } from '../providers/netease/util.js'

const equal = (a,b) => { const x=Buffer.from(String(a||'')),y=Buffer.from(String(b||'')); return x.length===y.length && timingSafeEqual(x,y) }
const fail = (status,code) => Object.assign(new Error(code),{status,code})
const requireArray=(v)=>{if(!Array.isArray(v))throw fail(502,'UPSTREAM_SCHEMA_CHANGED');return v}
const httpsCover=v=>typeof v==='string'?v.replace(/^\/\//,'https://').replace(/^http:\/\//,'https://'):''
const cookies = raw => Object.fromEntries(String(raw||'').split(';').map(v=>{const i=v.indexOf('=');return i>0?[v.slice(0,i).trim(),v.slice(i+1).trim()]:[]}).filter(v=>v.length===2))
const qqUid = (record) => {const c=cookies(record.cookie);const id=String(c.wxuin||c.uin||record.userInfo?.userId||'').replace(/^o?0*/,'');if(!/^\d+$/.test(id))throw fail(422,'ACCOUNT_ID_UNAVAILABLE');return id}
const neUid = record => {const id=String(record.userInfo?.userId||'');if(!/^\d+$/.test(id))throw fail(422,'ACCOUNT_ID_UNAVAILABLE');return id}
const ne = async (path,params,cookie,crypto='weapi')=>{const r=await neteaseRequest('POST','https://music.163.com/api/'+path,params,{crypto,cookie,signal:AbortSignal.timeout(15000),maxResponseBytes:4194304});if(Number(r?.code)!==200)throw fail(502,'NETEASE_UPSTREAM_'+(Number.isInteger(r?.code)?r.code:'INVALID'));return r}
const qq = async (path,params,cookie)=>{const r=await fetch('https://c.y.qq.com/'+path+'?'+new URLSearchParams(params),{headers:{Cookie:cookie,Referer:'https://y.qq.com/','User-Agent':'Mozilla/5.0'},redirect:'error',signal:AbortSignal.timeout(15000)});if(!r.ok)throw fail(502,'QQ_UPSTREAM_HTTP_'+r.status);const j=await r.json();if(Number(j?.code)!==0)throw fail(502,'QQ_UPSTREAM_'+(Number.isInteger(j?.code)?j.code:'INVALID'));return j.data}
// Discovery CGI definitions follow QQMusicApi recommend.py, top.py and search.py.
const qqCgi=async(record,module,method,param={})=>{
 const c=cookies(record.cookie)
 const body={comm:{uin:qqUid(record),format:'json',ct:11,cv:14090008,authst:c.qqmusic_key||c.qm_keyst||''},req:{module,method,param}}
 const url=new URL('https://u.y.qq.com/cgi-bin/musicu.fcg')
 url.searchParams.set('data',JSON.stringify(body))
 const response=await fetch(url,{headers:{Cookie:record.cookie,Referer:'https://y.qq.com/','User-Agent':'Mozilla/5.0'},redirect:'error',signal:AbortSignal.timeout(15000)})
 if(!response.ok)throw fail(502,'QQ_UPSTREAM_HTTP_'+response.status)
 const j=await response.json()
 if(Number(j?.code)!==0||Number(j?.req?.code)!==0)throw fail(502,'QQ_CGI_'+(Number.isInteger(j?.req?.code)?j.req.code:'INVALID'))
 if(!j.req.data||typeof j.req.data!=='object')throw fail(502,'UPSTREAM_SCHEMA_CHANGED')
 return j.req.data
}
const qqAsset=(uid,type,offset,limit,cookie)=>qq('fav/fcgi-bin/fcg_get_profile_order_asset.fcg',{format:'json',inCharset:'utf8',outCharset:'utf-8',platform:'yqq.json',needNewCode:0,loginUin:uid,hostUin:0,notice:0,g_tk:5381,ct:20,cid:205360956,userid:uid,reqtype:type,sin:offset,ein:offset+limit-1},cookie)
const neSong=s=>({id:String(s.id||''),title:s.name||'',artist:(s.ar||s.artists||[]).map(x=>x.name).join(' / '),album:s.al?.name||s.album?.name||'',cover:httpsCover(s.al?.picUrl||s.album?.picUrl),duration:Number(s.dt||s.duration||0)/1000})
const qqSong=s=>({id:String(s.songmid||s.mid||''),title:s.songname||s.name||s.title||'',artist:(s.singer||[]).map(x=>x.name).join(' / '),album:s.albumname||s.album?.name||'',cover:(s.albummid||s.album?.mid)?'https://y.gtimg.cn/music/photo_new/T002R300x300M000'+(s.albummid||s.album.mid)+'.jpg':'',duration:Number(s.interval||0),numericId:String(s.songid||s.id||'')})
const nePlaylist=p=>({id:String(p.id||''),name:p.name||'',cover:httpsCover(p.coverImgUrl||p.picUrl),trackCount:Number(p.trackCount||0),playCount:Number(p.playCount||p.playcount||0),creator:p.creator?.nickname||'',collected:Boolean(p.subscribed),specialType:Number(p.specialType||0),description:p.description||''})
const qqPlaylist=(p,collected=false)=>({id:String(p.dissid||p.tid||''),name:p.diss_name||p.dissname||p.title||'',cover:httpsCover(p.diss_cover||p.cover||p.logo||p.imgurl),trackCount:Number(p.song_count||p.song_num||p.song_cnt||p.songnum||0),creator:p.nickname||'',collected,description:p.diss_desc||p.desc||''})
const clean=rows=>rows.filter(x=>x.id&&(x.name||x.title))
export async function readLibrary(type,server,record,offset=0,limit=30){
 const cookie=record.cookie
 if(type==='profile'){const p=record.userInfo||{};return {connected:true,userId:String(p.userId||''),nickname:p.nickname||'',avatarUrl:httpsCover(p.avatarUrl),vipType:p.vipType??null}}
 if(server==='netease'){
  const uid=neUid(record)
  if(type==='albums'){
   const j=await ne('album/sublist',{offset,limit,total:true},cookie)
   return {items:clean(requireArray(j.data).map(x=>({id:String(x.id||''),name:x.name||'',cover:httpsCover(x.picUrl),artist:(x.artists||[]).map(y=>y.name).join(' / '),trackCount:Number(x.size||0)}))),more:Boolean(j.hasMore)}
  }
  if(type==='album_detail'){
   const id=String(record.chartId||'')
   if(!/^\d{1,20}$/.test(id))throw fail(400,'INVALID_ALBUM_ID')
   const j=await ne('v1/album/'+id,{},cookie)
   return {items:clean(requireArray(j.songs).map(neSong))}
  }
  if(type==='comments'){
   const id=String(record.chartId||'')
   if(!/^\d{1,20}$/.test(id))throw fail(400,'INVALID_RESOURCE_ID')
   const resource=(record.resourceType==='playlist'?'A_PL_0_':'R_SO_4_')+id
   const j=await ne('v1/resource/comments/'+resource,{rid:resource,offset,limit,total:offset===0},cookie)
   const norm=x=>({id:String(x.commentId||''),nickname:x.user?.nickname||'',avatarUrl:httpsCover(x.user?.avatarUrl),content:x.content||'',time:Number(x.time||0),likedCount:Number(x.likedCount||0),replyCount:Number(x.replyCount||0)})
   return {items:requireArray(j.comments).map(norm),hotComments:offset===0?(j.hotComments||[]).map(norm):[],total:Number(j.total||0),more:Boolean(j.more)}
  }
  if(type==='playlists'){const j=await ne('user/playlist',{uid,offset,limit},cookie);return {items:clean(requireArray(j.playlist).map(nePlaylist)),more:Boolean(j.more)}}
  if(type==='liked'){const j=await ne('song/like/get',{uid},cookie);const ids=requireArray(j.ids).slice(offset,offset+limit);if(!ids.length)return {items:[],more:false};const d=await ne('v3/song/detail',{c:JSON.stringify(ids.map(id=>({id})))},cookie);return {items:clean(requireArray(d.songs).map(neSong)),more:offset+limit<j.ids.length}}
  if(type==='recent'){const j=await ne('play-record/song/list',{limit:100},cookie);const rows=requireArray(j.data?.list);return {items:clean(rows.slice(offset,offset+limit).map(x=>neSong(x.data||x.song||{}))),more:offset+limit<rows.length}}
  if(type==='daily'){const j=await ne('v3/discovery/recommend/songs',{},cookie);return {items:clean(requireArray(j.data?.dailySongs||j.recommend).map(neSong))}}
  if(type==='recommend_playlists'){const j=await ne('v1/discovery/recommend/resource',{},cookie);return {items:clean(requireArray(j.recommend).map(nePlaylist))}}
  if(type==='hot'){const j=await ne('hotsearchlist/get',{type:1111},cookie);return {items:requireArray(j.data).map(x=>({keyword:x.searchWord||'',score:x.score,content:x.content||''})).filter(x=>x.keyword)}}
  if(type==='charts'){const j=await ne('toplist/detail',{},cookie);return {items:clean(requireArray(j.list).map(x=>({...nePlaylist(x),updateFrequency:x.updateFrequency||'',tracks:x.tracks||[]})))}}
 }else{
  const uid=qqUid(record)
  if(type==='album_detail'){
   const id=String(record.chartId||'')
   if(!/^[a-zA-Z0-9]{1,40}$/.test(id))throw fail(400,'INVALID_ALBUM_ID')
   if(/^\d+$/.test(id)&&!Number.isSafeInteger(Number(id)))throw fail(400,'INVALID_ALBUM_ID')
   const j=await qqCgi(record,'music.musichallAlbum.AlbumSongList','GetAlbumSongList',{begin:offset,num:limit,...(/^\d+$/.test(id)?{albumId:Number(id)}:{albumMid:id})})
   const rows=requireArray(j.songList)
   return {items:clean(rows.map(x=>qqSong(x.songInfo||x))),more:offset+rows.length<Number(j.totalNum||0)}
  }
  if(type==='albums'){
   const c=cookies(cookie),euin=c.euin||c.encryptUin||c.encrypt_uin||''
   if(!euin)throw fail(422,'QQ_ENCRYPTED_ACCOUNT_ID_UNAVAILABLE')
   const j=await qqCgi(record,'music.musicasset.AlbumFavRead','CgiGetAlbumFavInfo',{euin,offset,size:limit})
   return {items:clean(requireArray(j.v_list).map(x=>({id:String(x.mid||x.id||''),name:x.name||x.title||'',artist:(x.v_singer||[]).map(y=>y.name).join(' / '),cover:x.mid?'https://y.gtimg.cn/music/photo_new/T002R300x300M000'+x.mid+'.jpg':'',trackCount:Number(x.songnum||0)}))),more:Boolean(j.hasmore)}
  }
  if(type==='comments'){
   const id=String(record.chartId||'')
   if(!/^\d{1,20}$/.test(id))throw fail(400,'QQ_COMMENT_REQUIRES_NUMERIC_ID')
   const cursor=String(record.cursor||'')
   if(cursor.length>256)throw fail(400,'INVALID_CURSOR')
   if(offset>0&&!cursor)throw fail(400,'QQ_COMMENT_CURSOR_REQUIRED')
   const hot=record.sort==='hot'
   const param={BizType:record.resourceType==='playlist'?3:1,BizId:id,PageSize:limit,PageNum:Math.floor(offset/limit),LastCommentSeqNo:cursor,PicEnable:1,...(hot?{HotType:1,WithAirborne:0}:{HashTagID:'',SelfSeeEnable:1,AudioEnable:1})}
   const j=await qqCgi(record,'music.globalComment.CommentRead',hot?'GetHotCommentList':'GetNewCommentList',param)
   if(j.SubCode!==undefined&&Number(j.SubCode)!==0)throw fail(502,'QQ_COMMENT_'+Number(j.SubCode))
   const list=j.CommentList,rows=requireArray(list?.Comments)
   return {items:rows.map(x=>({id:String(x.CmId||''),nickname:x.Nick||'',avatarUrl:httpsCover(x.Avatar),content:x.Content||'',time:Number(x.PubTime||0)*1000,likedCount:Number(x.PraiseNum||0),replyCount:Number(x.ReplyCnt||0)})),total:Number(list.Total||j.TotalCmNum||0),more:Boolean(list.HasMore),nextCursor:String(rows.at(-1)?.SeqNo||'')}
  }
  if(type==='daily'){
   const d=await qqCgi(record,'music.radioProxy.MbTrackRadioSvr','get_radio_track',{id:99,num:5,from:0,scene:0,song_ids:[]})
   return {items:clean(requireArray(d.tracks).map(qqSong)),kind:'guess'}
  }
  if(type==='recommend_playlists'){
   const d=await qqCgi(record,'music.playlist.PlaylistSquare','GetRecommendFeed',{From:offset,Size:limit})
   return {items:clean(requireArray(d.List).map(x=>x.Playlist?.basic).filter(Boolean).map(x=>({id:String(x.id||x.tid||x.dissid||''),name:x.title||x.dissname||x.name||'',cover:httpsCover(x.cover?.default_url||x.picurl),trackCount:Number(x.song_cnt||x.songnum||x.songNum||0),playCount:Number(x.play_cnt||x.listennum||x.playCnt||0),creator:x.creator?.nick||'',collected:false}))),more:Boolean(d.HasMore)}
  }
  if(type==='charts'){
   const d=await qqCgi(record,'music.musicToplist.Toplist','GetAll')
   return {items:clean(requireArray(d.group).flatMap(g=>requireArray(g.toplist)).map(x=>({id:String(x.topId||''),kind:'chart',name:x.title||'',cover:httpsCover(x.frontPicUrl||x.headPicUrl),trackCount:Number(x.totalNum||0),updateFrequency:x.updateTime||'',tracks:(x.song||[]).slice(0,3).map(t=>({first:t.title||'',second:t.singerName||''}))})))}
  }
  if(type==='chart_detail'){
   const id=String(record.chartId||'')
   if(!/^\d{1,10}$/.test(id))throw fail(400,'INVALID_CHART_ID')
   const d=await qqCgi(record,'music.musicToplist.Toplist','GetDetail',{topId:Number(id),offset,num:limit,withTags:true})
   const rows=requireArray(d.songInfoList)
   return {items:clean(rows.map(qqSong)),more:offset+rows.length<Number(d.data?.totalNum||0)}
  }
  if(type==='hot'){
   const d=await qqCgi(record,'music.musicsearch.HotkeyService','GetHotkeyForQQMusicMobile',{search_id:String(Date.now())})
   return {items:requireArray(d.vec_hotkey).map(x=>({keyword:x.query||x.title||'',score:x.score||'',content:x.description||''})).filter(x=>x.keyword)}
  }
  if(type==='playlists'){const [a,b]=await Promise.all([qq('rsc/fcgi-bin/fcg_user_created_diss',{hostuin:uid,sin:offset,size:limit,format:'json',inCharset:'utf8',outCharset:'utf-8'},cookie),qqAsset(uid,3,offset,limit,cookie)]);const owned=requireArray(a?.disslist||a?.list).map(x=>qqPlaylist(x));const collected=requireArray(b?.cdlist).map(x=>qqPlaylist(x,true));const seen=new Set();return {items:clean([...owned,...collected]).filter(x=>!seen.has(x.id)&&seen.add(x.id)),more:owned.length===limit||collected.length===limit}}
  if(type==='liked'){const d=await qqAsset(uid,1,offset,limit,cookie);const rows=requireArray(d.songlist);return {items:clean(rows.map(x=>qqSong(x.data||x))),more:offset+rows.length<Number(d.totalsong||0)}}
 }
 throw fail(501,'RABBIT_FEATURE_NOT_IMPLEMENTED')
}
export default async function rabbitLibrary(c){
 const secret=process.env.RABBIT_LIBRARY_TOKEN_ID
 const token=c.get('tokenData')
 // Explicit opt-in from an administrator; preserve optional legacy environment restriction.
 if(!token||!(Array.isArray(token.permissions)&&token.permissions.includes('rabbit:library:read')||secret&&equal(token.id,secret))||secret&&!equal(token.id,secret))return c.json({code:'RABBIT_LIBRARY_FORBIDDEN'},403)
 const server=c.req.query('server'),type=c.req.query('type')
 if(!['netease','tencent'].includes(server))return c.json({code:'INVALID_PLATFORM'},400)
 const offset=Number(c.req.query('offset')??0),limit=Number(c.req.query('limit')??30)
 if(!Number.isSafeInteger(offset)||offset<0||offset>10000||!Number.isSafeInteger(limit)||limit<1||limit>100)return c.json({code:'INVALID_PAGINATION'},400)
 if(!['profile','playlists','liked','recent','daily','recommend_playlists','hot','charts','chart_detail','albums','album_detail','comments'].includes(type)||(server==='tencent'&&type==='recent')||(server==='netease'&&type==='chart_detail'))return c.json({code:'RABBIT_FEATURE_NOT_IMPLEMENTED'},501)
 const id=process.env[server==='netease'?'RABBIT_NETEASE_COOKIE_ID':'RABBIT_TENCENT_COOKIE_ID']
 const configured=store.getCookies(server).filter(x=>x.isActive&&x.cookie&&x.userInfo?.userId)
 // Do not silently select a different user's account.
 const selected=id?configured.find(x=>x.id===id):configured.length===1?configured[0]:null
 const record=selected?.isValid!==false?selected:null
 if(!record)return c.json({code:'RABBIT_ACCOUNT_NOT_SELECTED'},422)
 try{return c.json(await readLibrary(type,server,{...record,chartId:c.req.query('id'),resourceType:c.req.query('resourceType'),cursor:c.req.query('cursor'),sort:c.req.query('sort')},offset,limit))}
 catch(e){return c.json({code:e.code||'RABBIT_UPSTREAM_FAILED',error:e.code||e.name||'Error'},e.status||502)}
}
