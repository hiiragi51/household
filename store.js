// ログインとデータの保存（Firebase）
// 古い控えがブラウザに残らないよう、ファイルを直したら index.html とここの ?v= の番号を上げる
import * as fb from './firebase.js?v=2';
import config from './firebase-config.js?v=2';

export const LISTS=['fixed','methods','utilities','utilitySettings','cards','cardBills','categories','expenses','meta','income','budgets'];
const TIMEOUT=15000;

export const configured=!!config.apiKey;
const app=configured?fb.initializeApp(config):null;
const auth=app&&fb.getAuth(app);
const db=app&&fb.initializeFirestore(app,{ignoreUndefinedProperties:true});

export const onUser=f=>fb.onAuthStateChanged(auth,f);
export const signOut=()=>fb.signOut(auth);
export function signIn(){
  const google=new fb.GoogleAuthProvider();
  google.setCustomParameters({prompt:'select_account'});
  return fb.signInWithPopup(auth,google);
}

// 通信できないときに保存待ちのまま残らないよう、トランザクションで書き込み、失敗ははっきり返す
function commit(work){
  let expired=false,timer;
  const late=new Promise((_,no)=>{timer=setTimeout(()=>{expired=true;no(Object.assign(new Error('timeout'),{code:'timeout'}))},TIMEOUT)});
  const run=fb.runTransaction(db,async t=>{if(expired)throw new Error('timeout');work(t)});
  return Promise.race([run,late]).finally(()=>clearTimeout(timer));
}

export function openStore(uid){
  const path=name=>fb.collection(db,'users',uid,name);
  const listeners=new Set();
  // 保存できた内容を、サーバーからの通知を待たずに画面へ反映する
  function reflect(name,id,data){
    for(const l of [...listeners]){
      if(l.name!==name||!l.last)continue;
      const docs=l.last.docs.filter(d=>d.id!==id);
      if(data&&l.match(data))docs.push({id,data:()=>data});
      l.last={...l.last,docs};l.next(l.last);
    }
  }
  function listen(name,source,match,next,fail){
    const l={name,match,next,last:null};listeners.add(l);
    // includeMetadataChanges: 端末内の控えからサーバーの確定した内容に変わったことも受け取る
    const stop=fb.onSnapshot(source,{includeMetadataChanges:true},s=>{
      l.last={docs:s.docs.map(d=>{const data=d.data();return{id:d.id,data:()=>data}}),metadata:{fromCache:s.metadata.fromCache}};
      next(l.last);
    },e=>{listeners.delete(l);fail(e)});
    return()=>{listeners.delete(l);stop()};
  }
  function list(name){
    return{
      doc(id){
        const ref=id?fb.doc(path(name),id):fb.doc(path(name));
        return{
          id:ref.id,
          async set(data){await commit(t=>t.set(ref,data));reflect(name,ref.id,data)},
          async delete(){await commit(t=>t.delete(ref));reflect(name,ref.id,null)},
        };
      },
      onSnapshot:(next,fail)=>listen(name,path(name),()=>true,next,fail),
    };
  }
  // 支出は1つの一覧に保存し、月ごとに読み込む
  function expensesOf(ym){
    const from=ym+'-01',to=ym+'-31',source=fb.query(path('expenses'),fb.where('date','>=',from),fb.where('date','<=',to));
    return{...list('expenses'),onSnapshot:(next,fail)=>listen('expenses',source,x=>x.date>=from&&x.date<=to,next,fail)};
  }
  // すべてのデータ。lists: {一覧の名前: {id: 内容}}
  async function readAll(){
    const all=await Promise.all(LISTS.map(async name=>[name,Object.fromEntries((await fb.getDocsFromServer(path(name))).docs.map(d=>[d.id,d.data()]))]));
    return Object.fromEntries(all);
  }
  // 同じidのものは上書きし、ファイルにないものは残す
  async function writeAll(lists){
    const rows=Object.entries(lists).flatMap(([name,docs])=>Object.entries(docs).map(([id,data])=>[name,id,data]));
    for(let i=0;i<rows.length;i+=300)await commit(t=>{for(const[name,id,data]of rows.slice(i,i+300))t.set(fb.doc(path(name),id),data)});
  }
  return{list,expensesOf,readAll,writeAll};
}

// バックアップのファイルを調べて、一覧ごとのデータにする。元の家計簿の「expenses-2026-12」形式も受け付ける
export function parseBackup(text){
  const file=JSON.parse(text),isObject=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
  if(file?.app!=='kakeibo'||!isObject(file.lists))throw new Error('not a backup');
  const out={};
  for(const[key,docs]of Object.entries(file.lists)){
    const name=/^expenses-\d{4}-\d\d$/.test(key)?'expenses':key;
    if(!LISTS.includes(name)||!isObject(docs))throw new Error('unknown list');
    out[name]??={};
    for(const[id,data]of Object.entries(docs)){
      if(!/^[\w\-.~:@+]{1,200}$/.test(id)||!isObject(data)||id in out[name])throw new Error('bad row');
      out[name][id]=data;
    }
  }
  return out;
}
export const backupText=lists=>JSON.stringify({app:'kakeibo',version:1,exportedAt:new Date().toISOString(),lists},null,1);
