// Serialized with the page adapter. DOM identities never cross the wire.
export function embeddedRuntime(actions, localAction, paintCursor, cursorPoint) {
  const documents=new WeakMap();
  const clean=s=>String(s??'').replace(/\s+/g,' ').trim().slice(0,500);
  const ignore='[data-bezbrowser-ignore],[data-bezbrowser-cursor],[data-dom-mirror-pixel],[aria-hidden=true],[inert],dialog:not([open])';
  const fields='input,textarea,select,[contenteditable]:not([contenteditable=false])';
  const controls=fields+',a[href],button,summary,[role],[aria-checked],[aria-pressed],[onclick],[tabindex],label,div,span,li,h1,h2,h3';
  const clickable=new Set('button link tab menuitem menuitemcheckbox menuitemradio checkbox radio switch combobox listbox option treeitem'.split(' '));
  const capabilities=Object.freeze({version:1,typedTextLimit:4096,trustedInput:false,tabs:false,frames:'same-origin',select:true});
  function observe(el) {
    const d=el.ownerDocument,w=d.defaultView;
    if(el.closest(ignore)||el.matches('input[type=hidden],input[type=password],input[type=file],[autocomplete=one-time-code],[autocomplete^=cc-]'))return;
    const linked=el.control;
    if(linked&&!linked.matches('input[type=checkbox],input[type=radio]'))return;
    if(linked&&linked.getClientRects().length)return;
    const control=linked||el;
    let role=el.getAttribute('role')||({a:'link',summary:'button',button:'button',textarea:'textarea',select:'combobox',h1:'heading',h2:'heading',h3:'heading'})[el.localName];
    if(!role&&control.localName==='input')role=({checkbox:'checkbox',radio:'radio',number:'spinbutton',search:'searchbox',button:'button',submit:'button',reset:'button'})[control.type]||'textbox';
    if(el.isContentEditable&&el.matches('[contenteditable]'))role='textbox';
    if(!role&&el.hasAttribute('aria-checked'))role='checkbox';
    if(!role){
      if(el.closest('button,a[href],[role=button],[contenteditable]'))return;
      if(!el.matches('[onclick],[aria-pressed]')&&(w.getComputedStyle(el).cursor!=='pointer'||el.parentElement&&w.getComputedStyle(el.parentElement).cursor==='pointer'))return;
      role='button';
    }
    if(!el.getClientRects().length||!el.checkVisibility({checkVisibilityCSS:true,checkOpacity:true}))return;
    const editable=el.matches(fields)&&!['checkbox','radio','button'].includes(role);
    const labelled=el.getAttribute('aria-labelledby')?.split(/\s+/).map(id=>d.getElementById(id)?.innerText).join(' ').trim();
    const name=clean(labelled||el.getAttribute('aria-label')||Array.from(el.labels||[],n=>n.innerText).join(' ')||el.placeholder||el.title||
      (editable?el.name||'Поле ввода':el.innerText));
    if(!name&&!editable)return;
    const group=el.parentElement?.closest('[role=group],fieldset,[role=dialog],form,section,li');
    const container=clean(group?.getAttribute('aria-label')||group?.querySelector('legend,h1,h2,h3')?.innerText);
    const flags=['checked','selected','pressed','expanded'].filter(k=>control[k]===true||control.getAttribute('aria-'+k)==='true'||control.getAttribute('data-state')===k);
    const disabled=control.matches(':disabled')||!!el.closest('[aria-disabled=true]');
    const readonly=control.readOnly||el.getAttribute('aria-readonly')==='true';
    if(disabled)flags.push('disabled');if(readonly)flags.push('readonly');
    const ops=disabled||readonly||!editable&&!clickable.has(role)?[]:['click','key','scroll'];
    if(editable&&ops.length)ops.push('type');
    return {name,role,container,flags,actions:ops};
  }
  function position(el,root){
    let node=el,d=el.ownerDocument;
    const r=el.getBoundingClientRect();
    let x=(Math.max(0,r.left)+Math.min(d.defaultView.innerWidth,r.right))/2;
    let y=(Math.max(0,r.top)+Math.min(d.defaultView.innerHeight,r.bottom))/2;
    for(;;){
      const hit=d.elementFromPoint(x,y);
      if(!hit||!node.contains(hit))return null;
      if(d===root)return {x,y,width:d.defaultView.innerWidth,height:d.defaultView.innerHeight};
      node=d.defaultView.frameElement;if(!node)return null;
      const box=node.getBoundingClientRect();
      x=box.left+(x+node.clientLeft)*box.width/node.offsetWidth;
      y=box.top+(y+node.clientTop)*box.height/node.offsetHeight;
      d=node.ownerDocument;
    }
  }
  function connect({document:d,sessionId,tabId,version=1,onCursor,storage,exclude, getURL}={}) {
    if(version!==1||!d?.defaultView||typeof sessionId!=='string'||!sessionId||!(typeof tabId==='string'&&tabId||Number.isSafeInteger(tabId)))throw Error('Expected v1 document, sessionId and tabId');
    const id=()=>crypto.randomUUID();
    const scope=JSON.stringify([sessionId,tabId]);
    if(!documents.has(d))documents.set(d,new Map());
    const sessions=documents.get(d);
    if(!sessions.has(scope))sessions.set(scope,{documentId:id(),revision:0,refs:new WeakMap(),receipts:new Map(),seq:0});
    const state=sessions.get(scope),{documentId}=state;
    if(storage===undefined)try{storage=d.defaultView.sessionStorage}catch{}
    function scan(){
      const targets=new Map();
      function visit(doc){
        for(const el of doc.querySelectorAll(controls+',iframe')){
          if(exclude?.contains(el))continue;
          if(el.localName==='iframe'){
            if(!el.closest(ignore)&&el.contentDocument?.body&&el.checkVisibility())visit(el.contentDocument);
            continue;
          }
          const data=observe(el);if(!data)continue;
          const signature=JSON.stringify(data),prior=state.refs.get(el);
          const ref=prior?.signature===signature?prior.ref:id();
          state.refs.set(el,{ref,signature});targets.set(ref,{el,node:{ref,...data}});
        }
      }
      visit(d);
      const href=getURL?getURL():d.URL;
      const fingerprint=JSON.stringify([href,...targets.keys()]);
      if(state.fingerprint!==fingerprint){
        state.previous=state.current;state.current=new Set(targets.keys());state.revision++;state.fingerprint=fingerprint;
      }
      return {targets,href};
    }
    function snapshot({query='',offset=0,limit=200,since}={}){
      const {targets,href}=scan(),url=new URL(href,d.baseURI),w=d.defaultView;
      const nodes=Array.from(targets.values(),t=>t.node).filter(n=>n.name.toLowerCase().includes(query.toLowerCase()));
      const end=offset+Math.max(1,Math.min(500,limit));
      const delta=since===state.revision?{added:[],removed:[]}:since===state.revision-1&&state.previous?
        {added:Array.from(state.current).filter(k=>!state.previous.has(k)),removed:Array.from(state.previous).filter(k=>!state.current.has(k))}:undefined;
      return {version:1,documentId,tabId,revision:state.revision,url:url.origin==='null'?'':url.origin+url.pathname,title:clean(d.title),
        viewport:{width:w.innerWidth,height:w.innerHeight},nodes:nodes.slice(offset,end),totalNodes:nodes.length,truncated:end<nodes.length,nextOffset:end<nodes.length?end:null,delta};
    }
    async function execute(command){
      const {operationId,name,args={}}=command||{};
      if(typeof operationId!=='string'||!operationId||operationId.length>160||!args||typeof args!=='object')return {status:'blocked'};
      const key='bezbrowser:v1:'+JSON.stringify([scope,operationId]);
      let saved=state.receipts.get(key);
      try{saved??=storage?.getItem(key)}catch{return {status:'unknown'}}
      if(saved)return {status:saved,operationId,replayed:true};
      if(!['browser_click','browser_type','browser_scroll','browser_key'].includes(name))return {status:'unsupported',reason:'Host navigation and browser tabs require a driver'};
      const op=name.slice(8),{targets}=scan();
      const hits=Array.from(targets.values()).filter(({node})=>args.ref?args.ref===node.ref:args.name===node.name&&(!args.container||args.container===node.container));
      const target=hits[0];
      const status=actions.decide(command,{documentId,tabId,revision:state.revision,hits:hits.length,same:!!target?.el.isConnected,blocked:!target?.node.actions.includes(op)});
      if(status!=='applied')return {status};
      const {el,node}=target;
      if(op==='type'||op==='click')try{actions.plan('page',op,args)}catch{return {status:'blocked'}}
      if(op==='key'&&(!args.key||typeof args.key!=='string'))return {status:'blocked'};
      el.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});
      const point=position(el,d);if(!point)return {status:'blocked',reason:'Target is obscured'};
      if(!el.isConnected||JSON.stringify(observe(el))!==state.refs.get(el)?.signature)return {status:'stale'};
      const receipt=value=>{state.receipts.set(key,value);storage?.setItem(key,value);return {status:value,operationId}};
      try{
        receipt('unknown');
        const event={action:op,...point,documentId,tabId,operationId,seq:++state.seq};
        if(onCursor)onCursor(event);else paintCursor(op,point.x,point.y);
        await localAction(el.ownerDocument,op,args,el);
        const actual=el.isContentEditable?el.textContent:el.value;
        const verified=op==='type'&&args.clear!==false&&!args.submit&&el.isConnected&&
          (el.localName==='select'?el.selectedIndex===actions.optionIndex(Array.from(el.options),args.text):actual===args.text)||
          op==='click'&&['checkbox','radio','switch'].includes(node.role)&&el.isConnected&&observe(el)?.flags.includes('checked')===!node.flags.includes('checked');
        return receipt(verified?'verified':'applied');
      }catch{return {status:'unknown',operationId}}
    }
    return Object.freeze({capabilities,snapshot,execute});
  }
  return {version:'1.0.0',connect,paintCursor,cursorPoint,capabilities};
}
