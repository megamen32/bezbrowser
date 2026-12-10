/** Transport-independent browser SDK. No page code is evaluated on the server. */
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function unwrap(result){
  if(result?.isError){
    let detail=result.structuredContent?.error;
    if(!detail){const message=result.content?.find(x=>x.type==='text')?.text;try{detail=JSON.parse(message??'{}');}catch{detail={message};}}
    throw Object.assign(new Error(detail.message??'Browser command failed'),detail);
  }
  const image=result?.content?.find(x=>x.type==='image');
  if(result?.structuredContent!==undefined)return image?{...result.structuredContent,image:{data:image.data,mimeType:image.mimeType}}:result.structuredContent;
  if(image)return {image:{data:image.data,mimeType:image.mimeType}};
  const text=result?.content?.find(x=>x.type==='text')?.text;
  if(text!==undefined){try{return JSON.parse(text);}catch{return text;}}
  return result;
}
const spec=value=>typeof value==='string'?{css:value}:value;
const failure=(code,message)=>Object.assign(new Error(message),{code});
const downloadKeys=item=>[item.id===undefined?undefined:`id:${item.id}`,item.guid?`guid:${item.guid}`:undefined].filter(Boolean);
function clipboardText(result){
  if(result.text!==undefined)return result.text;
  const item=result.items?.find(value=>value.mimeType==='text/plain');if(!item)return '';
  return item.encoding==='base64'?new TextDecoder().decode(Uint8Array.from(atob(item.data),value=>value.charCodeAt(0))):item.data;
}

export function createBrowser({callTool,browserId,sessionId,owner='JavaScript session'}={}){
  if(typeof callTool!=='function')throw new TypeError('Supply callTool(name, arguments).');
  const tabs=new Map();
  const api={browserId,sessionId,owner,
    async call(name,args={}){return unwrap(await callTool(name,{...(api.browserId?{browserId:api.browserId}:{}),...args}));},
    async status(){return unwrap(await callTool('browser_status',{}));},
    async finalize(){if(!api.sessionId)return {tabs:[]};return api.call('browser_session_finalize',{sessionId:api.sessionId});},
  };
  api.tabs={
    async list({owned=false}={}){return (await api.call('browser_tabs',{action:'list',...(owned&&api.sessionId?{sessionId:api.sessionId}:{})})).tabs;},
    async new(url='about:blank',options={}){
      const r=await api.call('browser_tabs',{action:'create',url,owner:api.owner,...(api.sessionId?{sessionId:api.sessionId}:{}),...options});
      api.sessionId=r.sessionId??api.sessionId;api.browserId=r.browserId??api.browserId;
      const tab=new BrowserTab(api,r.tab?.tabId??r.tab?.id??r.lease.tabId,r.lease?.leaseId);tabs.set(tab.id,tab);return tab;
    },
    async get(tabId,options={}){
      const cached=tabs.get(tabId);
      const r=await api.call('browser_tab_claim',{tabId,owner:api.owner,...(cached?.leaseId?{leaseId:cached.leaseId}:{}),...(api.sessionId?{sessionId:api.sessionId}:{}),...options});
      api.sessionId=r.sessionId??api.sessionId;api.browserId=r.browserId??api.browserId;
      const tab=cached??new BrowserTab(api,tabId,r.leaseId);tab.leaseId=r.leaseId;tabs.set(tabId,tab);return tab;
    },
  };
  api.user={openTabs:()=>api.tabs.list(),history:args=>api.call('browser_history',args)};
  api.management={windows:args=>api.call('browser_windows',args),bookmarks:args=>api.call('browser_bookmarks',args),groups:args=>api.call('browser_groups',args),sessions:args=>api.call('browser_sessions',args),audit:args=>api.call('browser_audit',args)};
  return api;
}

class BrowserTab{
  constructor(browser,id,leaseId){
    this.browser=browser;this.id=id;this.leaseId=leaseId;this.arming=Promise.resolve();
    this.playwright=new PageAPI(this);this.dom_cua={get_visible_dom:options=>this.snapshot(options),click:({node_id})=>this.playwright.locator({ref:node_id}).click(),double_click:({node_id})=>this.playwright.locator({ref:node_id}).dblclick(),type:({node_id,text})=>this.playwright.locator({ref:node_id}).fill(text),keypress:({node_id,key})=>this.playwright.locator({ref:node_id}).press(key),scroll:({node_id,x=0,y=0})=>this.playwright.locator(node_id?{ref:node_id}:'body').scroll({dx:x,dy:y})};
    this.clipboard={read:args=>this.call('browser_clipboard_read',args),readText:async()=>clipboardText(await this.call('browser_clipboard_read')),write:items=>this.call('browser_clipboard_write',{items}),writeText:text=>this.call('browser_clipboard_write',{text}),paste:args=>this.call('browser_clipboard_paste',args)};
    this.dev={logs:args=>this.call('browser_logs',args),events:args=>this.call('browser_events',args)};
    this.content={read:args=>this.call('browser_content',args),export:args=>this.call('browser_export',args)};
    this.auth={request:args=>this.call('browser_auth',{action:'request',...args}),status:credentialId=>this.call('browser_auth',{action:'status',credentialId}),apply:(credentialId,args)=>this.call('browser_auth',{action:'apply',credentialId,...args}),cancel:credentialId=>this.call('browser_auth',{action:'cancel',credentialId})};
    this.webmcp={discover:async args=>{const r=await this.call('browser_webmcp',{action:'discover',...args});return {...r,tools:r.tools?.map(tool=>({...tool,generation:r.generation,...(args?.fromOrigins?{fromOrigins:[...args.fromOrigins]}:{})}))??[]};},invoke:(tool,args)=>this.call('browser_webmcp',{action:'invoke',generation:tool.generation,toolId:tool.toolId??tool.id,name:tool.name,arguments:args,...(tool.fromOrigins?{fromOrigins:tool.fromOrigins}:{})})};
    this.cua={click:args=>this.call('browser_click',args),type:({text})=>this.call('browser_type',{text}),keypress:({keys})=>this.call('browser_key',{key:Array.isArray(keys)?keys.join('+'):keys}),move:({x,y})=>this.cdp('Input.dispatchMouseEvent',{type:'mouseMoved',x,y}),scroll:({x=0,y=0,deltaX=0,deltaY=0})=>this.cdp('Input.dispatchMouseEvent',{type:'mouseWheel',x,y,deltaX,deltaY})};
  }
  async call(name,args={},internal=false){if(!internal)await this.arming;return this.browser.call(name,{tabId:this.id,...(this.leaseId?{leaseId:this.leaseId}:{}),...args});}
  async goto(url,options={}){const {waitUntil,...args}=options;const r=await this.call('browser_navigate',{url,...args});if(waitUntil)await this.playwright.waitForLoadState(waitUntil,{timeout:args.timeoutMs});return r;}
  back(){return this.call('browser_navigation',{action:'back'});}
  forward(){return this.call('browser_navigation',{action:'forward'});}
  reload(options={}){return this.call('browser_navigation',{action:'reload',...options});}
  async close(){const result=await this.call('browser_tabs',{action:'close'});this.leaseId=undefined;return result;}
  async release(){const result=await this.call('browser_tab_release');this.leaseId=undefined;return result;}
  markDeliverable(){return this.call('browser_tab_mark',{status:'deliverable'});}
  markHandoff(){return this.call('browser_tab_mark',{status:'handoff'});}
  async requestUserTakeover(reason){const result=await this.call('browser_takeover',{reason});this.leaseId=undefined;return result;}
  async resume(){this.leaseId=undefined;return this.call('browser_resume');}
  snapshot(args={}){return this.call('browser_dom_snapshot',args);}
  screenshot(args={}){return this.call('browser_screenshot',args);}
  cdp(method,params={},sessionId){return this.call('browser_cdp',{method,params,...(sessionId?{sessionId}:{})});}
  evaluate(expression){return this.call('browser_evaluate',{expression,awaitPromise:true});}
  async getJsDialog(){const r=await this.call('browser_dialog_get');const dialog=r.dialog??r;if(!dialog?.dialogId)return null;return {...dialog,accept:text=>this.call('browser_dialog_handle',{accept:true,dialogId:dialog.dialogId,...(text===undefined?{}:{promptText:text})}),dismiss:()=>this.call('browser_dialog_handle',{accept:false,dialogId:dialog.dialogId})};}
}

class PageAPI{
  constructor(tab,frame){this.tab=tab;this.frame=frame;}
  locator(value){return new Locator(this.tab,spec(value),this.frame);}
  getByRole(role,options={}){return this.locator({role,...options});}
  getByText(text,options={}){return this.locator({text,...options});}
  getByLabel(label,options={}){return this.locator({label,...options});}
  getByPlaceholder(placeholder,options={}){return this.locator({placeholder,...options});}
  getByTestId(testId){return this.locator({testId});}
  frameLocator(value){return new PageAPI(this.tab,{path:[...(this.frame?.path??[]),spec(value)]});}
  domSnapshot(options={}){return this.tab.snapshot({...options,...(this.frame?{frame:this.frame}:{})});}
  waitForURL(url,options={}){return this.tab.call('browser_wait',{state:'url',url,match:options.match??(url.includes('*')?'glob':'exact'),...(options.timeout?{timeoutMs:options.timeout}:{}),...(this.frame?{frame:this.frame}:{})});}
  waitForLoadState(state='load',options={}){return this.tab.call('browser_wait',{state,...(options.timeout?{timeoutMs:options.timeout}:{}),...(this.frame?{frame:this.frame}:{})});}
  async expectNavigation(action,options={}){const result=await action();if(options.url)await this.waitForURL(options.url,options);await this.waitForLoadState(options.waitUntil??'load',options);return result;}
  async withDialog(handler,action,{timeout=30000}={}){
    // Observe before the action, then handle concurrently with a blocked CDP call.
    await this.tab.getJsDialog();
    let active=true;
    const monitor=(async()=>{
      const end=Date.now()+timeout;
      while(active&&Date.now()<end){const dialog=await this.tab.getJsDialog();if(dialog){await handler(dialog);return;}await sleep(50);}
      if(active)throw failure('WAIT_TIMEOUT','No JavaScript dialog appeared before timeout.');
    })();
    const work=Promise.resolve().then(action);
    try{const [result]=await Promise.all([work,monitor]);return result;}finally{active=false;}
  }
  waitForEvent(event,{timeout=30000}={}){
    if(!['download','filechooser'].includes(event))throw new TypeError('Only download and filechooser are supported.');
    const tab=this.tab,previous=tab.arming.catch(()=>{});
    const armed=previous.then(async()=>{
      const arm=await tab.call('browser_files_arm',{kind:event==='download'?'download':'upload'},true);
      const baseline=event==='download'?await tab.call('browser_files_status',{generation:arm.generation,kind:'download',waitMs:0},true):{};
      return {...arm,baseline:new Set((baseline.downloads??[]).flatMap(downloadKeys))};
    });
    tab.arming=armed.then(()=>{});tab.arming.catch(()=>{});
    const pending=(async()=>{
      const arm=await armed;const until=Date.now()+timeout;
      // Action calls wait for arm above. Status polls never hold the tab queue waiting for that action.
      while(Date.now()<until){
        await sleep(50);
        const status=await tab.call('browser_files_status',{generation:arm.generation,kind:event==='download'?'download':'upload',waitMs:0},true);
        if(event==='filechooser'&&status.chooser){
          const chooser=status.chooser;
          return {isMultiple:chooser.mode==='selectMultiple',setFiles:files=>tab.call('browser_files_upload',{generation:arm.generation,chooserId:chooser.chooserId,...(typeof files==='string'?{paths:[files]}:Array.isArray(files)&&typeof files[0]==='string'?{paths:files}:{files:Array.isArray(files)?files:[files]})})};
        }
        const found=event==='download'?status.downloads?.find(item=>downloadKeys(item).length&&!downloadKeys(item).some(key=>arm.baseline.has(key))):undefined;
        if(found){
          return {...found,async path(){
            let item=found;const pathUntil=Date.now()+timeout;
            do{
              const next=await tab.call('browser_files_status',{...(item.id===undefined?{}:{downloadId:item.id}),waitMs:0},true);
              item=next.downloads.find(x=>found.id!==undefined?x.id===found.id:x.guid===found.guid)??item;
              if(item.state==='interrupted')throw failure('DOWNLOAD_INTERRUPTED',item.error??'Download interrupted.');
              if(item.state==='complete')return item.filename??null;
              await sleep(100);
            }while(Date.now()<pathUntil);
            throw failure('WAIT_TIMEOUT','Download did not complete before timeout.');
          }};
        }
      }
      throw failure('WAIT_TIMEOUT',`Timed out waiting for ${event}.`);
    })();
    // A caller may trigger the action before awaiting this promise; suppress only unhandled-rejection reporting.
    pending.catch(()=>{});return pending;
  }
}

class Locator{
  constructor(tab,locator,frame){this.tab=tab;this.spec=locator;this.frame=frame;}
  locator(child){return new Locator(this.tab,{chain:[this.spec,spec(child)]},this.frame);}
  getByRole(role,options={}){return this.locator({role,...options});}
  getByText(text,options={}){return this.locator({text,...options});}
  getByLabel(label,options={}){return this.locator({label,...options});}
  getByPlaceholder(placeholder,options={}){return this.locator({placeholder,...options});}
  getByTestId(testId){return this.locator({testId});}
  filter(options={}){const {hasText,...filter}=options;return new Locator(this.tab,{...this.spec,filter:{...filter,...(hasText===undefined?{}:{text:hasText}),...(filter.has instanceof Locator?{has:filter.has.spec}:{}),...(filter.hasNot instanceof Locator?{hasNot:filter.hasNot.spec}:{})}},this.frame);}
  nth(index){return new Locator(this.tab,{...this.spec,nth:index},this.frame);}
  first(){return this.nth(0);}
  last(){return this.nth(-1);}
  and(other){return new Locator(this.tab,{and:[this.spec,other.spec]},this.frame);}
  or(other){return new Locator(this.tab,{or:[this.spec,other.spec]},this.frame);}
  action(action,options={}){const {timeout,...args}=options;return this.tab.call('browser_locator',{locator:this.spec,action,...(this.frame?{frame:this.frame}:{}),...(timeout?{timeoutMs:timeout}:{}),...args});}
  click(options){return this.action('click',options);}
  dblclick(options){return this.action('dblclick',options);}
  fill(text,options){return this.action('fill',{text,...options});}
  type(text,options){return this.action('type',{text,...options});}
  press(key,options){return this.action('press',{key,...options});}
  pressSequentially(text,options){return this.action('pressSequentially',{text,...options});}
  check(options){return this.action('check',options);}
  uncheck(options){return this.action('uncheck',options);}
  setChecked(checked,options){return this.action('setChecked',{checked,...options});}
  selectOption(values,options){return this.action('select',{values:Array.isArray(values)?values:[values],...options});}
  hover(options){return this.action('hover',options);}
  scroll(options){return this.action('scroll',options);}
  dragTo(target,options){return this.action('drag',{to:target instanceof Locator?target.spec:target,...(target instanceof Locator&&target.frame?{toFrame:target.frame}:{}),...options});}
  read(options){return this.action('read',options);}
  async count(){return (await this.action('count')).count;}
  async all(){return Array.from({length:await this.count()},(_,i)=>this.nth(i));}
  async allTextContents(){const r=await this.read({all:true,maxText:4000,limit:1000});if(r.truncated||r.nodes.some(x=>x.textTruncated))throw failure('TEXT_TRUNCATED','Text collection exceeds the bounded read. Use read() or narrower locators.');return r.nodes.map(x=>x.text);}
  async innerText(){const r=(await this.read({maxText:65536})).nodes[0];if(r?.textTruncated)throw failure('TEXT_TRUNCATED','Element text exceeds 65536 characters. Use content.read() or narrower locators.');return r?.text??'';}
  textContent(){return this.innerText();}
  async getAttribute(attribute){const node=(await this.read({attribute,maxText:65536})).nodes[0];if(node?.valueTruncated)throw failure('TEXT_TRUNCATED','Attribute exceeds 65536 characters.');return node?.value??null;}
  async isEnabled(){return (await this.read()).nodes[0]?.enabled??false;}
  async isVisible(){try{return (await this.read()).nodes[0]?.visible??false;}catch(e){if(e.code==='NO_MATCH')return false;throw e;}}
  waitFor({state='visible',timeout=30000}={}){return this.tab.call('browser_wait',{locator:this.spec,state,timeoutMs:timeout,...(this.frame?{frame:this.frame}:{})});}
  async downloadMedia(options={}){
    let read=await this.read({attribute:'href',maxText:65536}),item=read.nodes[0];
    if(!item?.value){read=await new Locator(this.tab,{ref:item.ref},this.frame).read({attribute:'src',maxText:65536});item=read.nodes[0];}
    if(item?.valueTruncated)throw failure('TEXT_TRUNCATED','Media URL exceeds 65536 characters.');
    const url=item?.value;
    if(!url)throw failure('MEDIA_URL_UNAVAILABLE','The element has no href or src.');
    return this.tab.call('browser_files_download',{action:'start',url:new URL(url,read.baseUrl??read.url).href,...options});
  }
}

export async function connectBrowser({url,token,clientId='bezbrowser-console',sessionId=globalThis.crypto.randomUUID(),browserId}={}){
  const {Client,StreamableHTTPClientTransport}=await import('@modelcontextprotocol/client');
  const endpoint=new URL(url);
  if(endpoint.protocol!=='https:'&&!(endpoint.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(endpoint.hostname)))throw new Error('Use HTTPS or a loopback MCP endpoint.');
  if(endpoint.username||endpoint.password)throw new Error('Pass credentials in token, not in the URL.');
  if(typeof token!=='string'||token.length<32||/\s/.test(token))throw new Error('Supply a bearer token of at least 32 non-whitespace characters.');
  const client=new Client({name:clientId,version:'0.4.0'});
  await client.connect(new StreamableHTTPClientTransport(endpoint,{requestInit:{headers:{authorization:`Bearer ${token}`,'x-bezbrowser-client-id':clientId,'x-bezbrowser-session-id':sessionId}}}));
  return {browser:createBrowser({browserId,sessionId,callTool:(name,args)=>client.callTool({name,arguments:args})}),close:()=>client.close()};
}
