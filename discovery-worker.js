// Scheduling and storage access live in the service worker. The existing
// offscreen document is the single recommendation loader for all views.
(() => {
  'use strict';
  const ALARM='kinoDiscoveryRefreshV1',TTL=90*60*1000;
  const localRead=new Set(['kinoDiscoveryCatalogV1','kinoDiscoveryFactsV1','kinoDiscoveryFeedV1','kinoDiscoveryHiddenV1','kinoStatsRatingsV1','kinoStatsWatchedV1','kinoStatsGenresV1']);
  const localWrite=new Set([...localRead].filter(k=>k.startsWith('kinoDiscovery')));
  const sessionKeys=new Set(['kinoDiscoveryPostersV2','kinoDiscoveryStatusV1']);
  const hostUrl=chrome.runtime.getURL('stats-offscreen.html');
  const viewUrls=new Set(['popup.html','sidepanel.html'].map(p=>chrome.runtime.getURL(p)));
  let opening=null,refresh=null;
  async function ensureHost(){
    if(await chrome.offscreen.hasDocument())return;
    if(!opening)opening=chrome.offscreen.createDocument({url:'stats-offscreen.html',
      reasons:['DOM_PARSER','LOCAL_STORAGE'],justification:'Parse Kinopoisk pages and prepare recommendations from saved local viewing history'})
      .catch(async error=>{if(!await chrome.offscreen.hasDocument())throw error;})
      .finally(()=>{opening=null;});
    await opening;
  }
  async function host(name,args={}){
    await ensureHost();
    const response=await chrome.runtime.sendMessage({action:'kinoDiscoveryHostCommand',name,args});
    if(!response?.ok)throw Error(response?.error||'Discovery host unavailable');
    return response.value;
  }
  function wake(){
    if(!refresh)refresh=host('refresh').finally(()=>{refresh=null;});
    return refresh;
  }
  async function account(){return self.KinoStatsAccount.detect();}
  async function scope(){const a=await account();return a.status==='logged-in'?String(a.id):'__local__';}
  async function storageRequest(message){
    const {area,op}=message;
    if(!['local','session'].includes(area))throw Error('Invalid storage area');
    const read=area==='local'?localRead:sessionKeys,write=area==='local'?localWrite:sessionKeys;
    if(op==='get'){
      const keys=typeof message.keys==='string'?[message.keys]:message.keys;
      if(!Array.isArray(keys)||!keys.every(k=>read.has(k)))throw Error('Invalid read keys');
      return chrome.storage[area].get(keys);
    }
    if(op==='set'){
      const values=message.values;
      if(!values||typeof values!=='object'||Array.isArray(values)||!Object.keys(values).every(k=>write.has(k)))throw Error('Invalid write keys');
      await chrome.storage[area].set(values);
      return null;
    }
    throw Error('Invalid storage operation');
  }
  chrome.runtime.onMessage.addListener((message,sender,respond)=>{
    if(!['kinoDiscoveryCommand','kinoDiscoveryStorage','kinoDiscoveryAccount'].includes(message?.action))return;
    if(sender.id!==chrome.runtime.id||sender.tab)return;
    const trustedHost=sender.url===hostUrl,trustedView=viewUrls.has(sender.url);
    if(!trustedHost&&!trustedView)return;
    const task=async()=>{
      if(message.action==='kinoDiscoveryStorage'){
        if(!trustedHost)throw Error('Not the discovery host');
        return {ok:true,value:await storageRequest(message)};
      }
      if(message.action==='kinoDiscoveryAccount')return {ok:true,value:await account()};
      if(!trustedView)throw Error('Not a discovery view');
      if(message.name==='open'){
        const id=await scope();
        // Reply before waiting for the catalog or posters.
        void wake().catch(error=>console.warn('[KinoHelper] Discovery:',error));
        return {ok:true,scope:id};
      }
      if(!['priority','hide','retry'].includes(message.name)||!/^(film|series):[1-9]\d{0,12}$/.test(message.key||''))throw Error('Invalid discovery command');
      const value=await host(message.name,{scope:message.scope,key:message.key});
      return {ok:true,value};
    };
    task().then(respond).catch(error=>respond({ok:false,error:String(error?.message||error)}));
    return true;
  });
  async function schedule(){
    if(!await chrome.alarms.get(ALARM))await chrome.alarms.create(ALARM,{periodInMinutes:1});
  }
  async function due(){
    const cache=(await chrome.storage.local.get('kinoDiscoveryCatalogV1')).kinoDiscoveryCatalogV1;
    const age=Date.now()-Number(cache?.savedAt||0);
    if((cache?.schema===2&&cache.personalizationSchema!==2&&age<TTL)||
      (Date.now()>=Number(cache?.retryAt||0)&&age>=TTL))await wake();
  }
  chrome.alarms.onAlarm.addListener(a=>{if(a.name===ALARM)void due().catch(()=>{});});
  chrome.runtime.onStartup.addListener(()=>{void schedule().then(()=>wake()).catch(()=>{});});
  chrome.runtime.onInstalled.addListener(()=>{void schedule().then(()=>wake()).catch(()=>{});});
  void schedule().catch(()=>{});
})();
