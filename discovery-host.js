// Shared offscreen document: only runtime API is available in this context.
(() => {
  'use strict';
  const send=async(message)=>{
    const result=await chrome.runtime.sendMessage(message);
    if(!result?.ok)throw Error(result?.error||'Discovery worker unavailable');
    return result.value;
  };
  const area=name=>{
    let writes=Promise.resolve();
    return {
      get:keys=>writes.then(()=>send({action:'kinoDiscoveryStorage',area:name,op:'get',keys})),
      set:values=>{
        const snapshot=JSON.parse(JSON.stringify(values));
        const task=writes.then(()=>send({action:'kinoDiscoveryStorage',area:name,op:'set',values:snapshot}));
        writes=task.catch(()=>{});return task;
      }
    };
  };
  const host=window.KinoDiscoveryHost={
    storage:{local:area('local'),session:area('session')},
    account:()=>send({action:'kinoDiscoveryAccount'}),
    publishImage:(key,src)=>void chrome.runtime.sendMessage({action:'kinoDiscoveryImageReady',key,src}).catch(()=>{})
  };
  chrome.runtime.onMessage.addListener((message,sender,respond)=>{
    if(message?.action!=='kinoDiscoveryHostCommand'||sender.id!==chrome.runtime.id||
       sender.tab||(sender.url&&sender.url!==chrome.runtime.getURL('background.js')))return;
    if(typeof host.handle!=='function'){respond({ok:false,error:'Discovery not initialized'});return false;}
    Promise.resolve().then(()=>host.handle(message.name,message.args))
      .then(value=>respond({ok:true,value})).catch(error=>respond({ok:false,error:String(error?.message||error)}));
    return true;
  });
})();
