// Runs inside the existing editor closure, retaining real media, settings and publishing.
export const VISUAL_EDITOR_JS = `// Shared visual controls injected into the canonical page editor closure.
// Keep the shortcuts local to this browser. Only count successful insertions.
const lpDefaults=['text','textphoto','buttons','hero','photobanner','events','gallery','cta','connectsignup'];
const lpCounts=(()=>{
 try{return JSON.parse(localStorage.getItem('tlc.blockCounts'))||{}}catch{return {}}
})();
function lpPopular(){
 const types=S.config.groups.flatMap(g=>g.types);
 return [...new Set([...lpDefaults,...types])].filter(t=>types.includes(t))
   .sort((a,b)=>(lpCounts[b]||0)-(lpCounts[a]||0)).slice(0,9);
}
function lpPreviewIcon(t){
 const lines='<path stroke="#628495" stroke-width="3" d="M6 11h29M6 18h36M6 25h24"/>';
 const picture='<path fill="#81bcaf" d="M1 31L20 9l12 13 8-8 17 17Z"/><circle cx="38" cy="8" r="4" fill="#eeb959"/>';
 const button='<rect x="6" y="19" width="28" height="9" rx="4" fill="#137971"/>';
 const heading='<rect x="6" y="6" width="38" height="5" rx="2" fill="#143f5a"/>';
 let art=lines;
 if(t==='textphoto')art='<g transform="scale(.72 1)">'+picture+'</g><g transform="translate(44 0) scale(.85 1)">'+lines+'</g>';
 else if(t==='photobanner')art=picture+heading;
 else if(t==='hero')art='<rect width="88" height="34" rx="3" fill="#103e58"/><path stroke="white" stroke-width="4" d="M7 13h52M7 22h30"/>';
 else if(t==='slideshow')art=picture+'<path stroke="#137971" stroke-width="3" d="M63 14h4m3 0h4m3 0h4"/>';
 else if(t==='buttons')art='<g transform="translate(0 -6)">'+button+'<g transform="translate(37 0)">'+button+'</g></g>';
 else if(['gallery','cardgrid','tiles','quicklinks','columns','partners','values','staff'].includes(t))
   art=[2,31,60].map(x=>'<g transform="translate('+x+' 2) scale(.45 .8)">'+(t==='columns'?lines:picture)+'</g>').join('');
 else if(['events','calendar','times','classes','servicetimes','countdown','chips'].includes(t))
   art='<rect x="6" y="5" width="23" height="24" rx="3" fill="#cee7e1"/><path stroke="#137971" stroke-width="6" d="M6 8h23"/><g transform="translate(33 0)">'+lines+'</g>';
 else if(['connectsignup','form','registration','signup','newsletter','contactform','prayerform'].includes(t))
   art='<path stroke="#a5bfca" stroke-width="6" d="M6 6h64M6 15h64"/><g transform="translate(0 3)">'+button+'</g>';
 else if(t==='video')art='<rect width="88" height="34" rx="3" fill="#143f5a"/><path fill="white" d="M39 8v18l15-9Z"/>';
 else if(t!=='text')art=heading+button;
 return '<svg aria-hidden="true" viewBox="0 0 88 34" width="88" height="34">'+art+'</svg>';
}
function lpSetupSearch(pal){
 const input=document.createElement('input');
 input.id='lpSearch';input.type='search';input.placeholder='Search all blocks';input.setAttribute('aria-label',input.placeholder);
 pal.querySelector('.ed-pal-label').replaceWith(input);
 input.oninput=()=>{S.blockQuery=input.value.trim().toLowerCase();renderPalette();pal.scrollTop=0};
 input.onkeydown=e=>{
   if(e.key==='Enter'){e.preventDefault();el.edPalChips.querySelector('[data-type]')?.click()}
 };
 el.edPalTabs.addEventListener('click',()=>{input.value='';S.blockQuery=''},true);
}
function lpEditButton(node,b){
 const key=node.dataset.list||'items',index=Number(node.dataset.item);
 const item=b[key]?.[index];
 if(!item||S.canvasStale)return;
 const original=JSON.stringify(item);
 const dialog=document.createElement('dialog');
 dialog.className='lp-quick';
 dialog.setAttribute('aria-label','Edit button');
 dialog.innerHTML='<form><strong>Edit button</strong><label>Button text<input name="label" required></label><label>Link<input name="url" required placeholder="/visit or https://…"></label>'+linkPicker('quick')+'<small role="status"></small><footer><button type="button">Cancel</button><button type="submit">Apply</button></footer></form>';
 document.body.append(dialog);
 const form=dialog.querySelector('form'),label=form.elements.label,url=form.elements.url;
 label.value=item.title||'';url.value=item.url||'';
 const warn=()=>{dialog.querySelector('small').textContent=tlcLinkWarning(url.value,S.linkTargets||[])};
 url.oninput=warn;warn();
 const picker=form.querySelector('select');
 if(picker)picker.onchange=()=>{if(picker.value)url.value=picker.value;warn()};
 form.querySelector('button').onclick=()=>dialog.close();
 dialog.onclose=()=>dialog.remove();
 form.onsubmit=e=>{
   e.preventDefault();
   const title=label.value.trim(),link=url.value.trim();
   if(!title||['empty','unusable'].includes(tlcLinkKind(link))||link.startsWith('//')||Array.from(link).some(c=>!c.trim())){
     dialog.querySelector('small').textContent='Enter button text and a valid link, such as /visit or https://example.org.';return;
   }
   if(JSON.stringify(findBlock(b.id)?.[key]?.[index])!==original){dialog.close();toast('The button changed. Open it again.');return}
   dialog.close();
   if(title!==item.title||link!==item.url)patch(b.id,{[key]:findBlock(b.id)[key].map((v,i)=>i===index?{...v,title,url:link}:v)},'Edited button','rerender');
 };
 dialog.showModal();label.select();
}
function lpQuickEdit(e){
 const target=e.target.closest('.tlcb-btn[data-item],.tlcb-media:has([data-act=photo]),.tlcb-gallery img,[data-act="photo"],[data-act="gallery"],[contenteditable="true"]');
 const wrap=target?.closest('.tlcb[data-id]');
 if(!wrap)return;
 const b=findBlock(wrap.dataset.id);
 if(!b)return;
 e.stopImmediatePropagation();
 if(isNarrow())document.body.classList.remove('lp-settings','lp-outline');
 lpSelect(b.id);
 if(target.matches('.tlcb-btn[data-item]')){e.preventDefault();lpEditButton(target,b)}
 else if(target.matches('.tlcb-media,img')||target.dataset.act){e.preventDefault();openPicker(b.id,b.type==='gallery'?'gallery':'photo')}
}

var lpTarget=null,lpPhase='live';
function lpP(b){return b.pilot||(b.pilot={});}
function lpFinish(label){note(label);renderTop();renderRail();renderChanges();scheduleSave();}
function lpRenderDecorations(){
 const phase=document.getElementById('lpPhase');
 if(phase)phase.parentElement.hidden=!S.blocks.some(b=>b.type==='countdown'||b.type==='photobanner'||b.pilot?.stamp);
 window.pilotDecorate(el.edPaper,S.blocks.map(b=>{const n=blockNode(b.id),resolved=n?.dataset.visualDesign?JSON.parse(n.dataset.visualDesign):{};return {...b,pilot:{...b.pilot,stamp:b.pilot?.stamp?{...b.pilot.stamp,fromInstant:resolved.stamp?.fromInstant,untilInstant:resolved.stamp?.untilInstant}:undefined}}}),lpPhase);}
var lpSetCanvas=setCanvas;setCanvas=function(html){lpSetCanvas(html);if(!S.config)return;lpInsertPoints();lpRenderDecorations();};
var lpRestyle=restyle;restyle=function(b){lpRestyle(b);lpRenderDecorations();};

var lpSelect=select;select=function(id){lpSelect(id);if(id){document.body.classList.add('lp-settings');document.body.classList.remove('lp-focus');fitPaper();}};
function lpOpenInsert(target){lpTarget=target||null;document.body.classList.add('lp-inserting');S.paletteOpen=true;S.group='Frequent';S.blockQuery='';renderPalette();
 const input=document.getElementById('lpSearch');input.value='';input.closest('.ed-pal').scrollTop=0;
 if(!isNarrow())input.focus();}
function lpInsertPoints(){
 el.edPaper.querySelectorAll('.lp-before').forEach(n=>n.remove());
 for(const b of S.blocks){const n=blockNode(b.id);if(!n)continue;const plus=document.createElement('button');plus.className='lp-insert lp-before';plus.dataset.before=b.id;plus.textContent='＋';plus.setAttribute('aria-label','Insert before '+def(b.type).label);n.before(plus);}
 const last=document.createElement('button');last.className='lp-insert lp-before';last.dataset.before='end';last.textContent='＋ Add a section';el.edPaper.querySelector('.tlcb-page')?.appendChild(last);
}
async function lpPlace(block,target,isNew){
 if(!block)return;
 releaseCanvas();
 if(S.canvasStale)await rerender();
 if(S.canvasStale)return;
 if(!isNew)block=findBlock(block.id)||block;
 pushHistory();const id=block.id;let existing=S.blocks.filter(b=>b.id!==id);const anchor=target?.id?existing.find(b=>b.id===target.id):null;
 delete lpP(block).layout;
 if(target?.group){const members=existing.filter(b=>b.pilot?.layout?.group===target.group);const ref=members[0]?.pilot.layout;if(ref)lpP(block).layout={...ref,column:target.column};const same=members.filter(b=>b.pilot.layout.column===target.column),last=same.at(-1)||members.at(-1);existing.splice(last?existing.indexOf(last)+1:existing.length,0,block);}
 else if(anchor&&(target.side==='left'||target.side==='right')){const group=anchor.pilot?.layout?.group||('g'+Date.now().toString(36));const ref=anchor.pilot?.layout||{group,column:target.side==='left'?1:0,ratio:60,reverse:false};lpP(anchor).layout={...ref};lpP(block).layout={...ref,column:target.side==='left'?0:1};existing.splice(existing.indexOf(anchor)+(target.side==='left'?0:1),0,block);}
 else{let at=anchor?existing.indexOf(anchor)+(target?.side==='after'?1:0):existing.length;if(anchor?.pilot?.layout&&target?.inside!==false)lpP(block).layout={...anchor.pilot.layout};existing.splice(at,0,block);}
 if(isNew){lpCounts[block.type]=(lpCounts[block.type]||0)+1;try{localStorage.setItem('tlc.blockCounts',JSON.stringify(lpCounts))}catch{}}
 S.blocks=existing;S.selectedId=id;
 if(isNew && block.type==='connectsignup'){
   S.tab='block';
   document.body.classList.remove('lp-outline','lp-focus');
   document.body.classList.add('lp-settings');
 }
 document.body.classList.remove('lp-inserting');lpTarget=null;await rerender();renderInspector();lpFinish(isNew?'Inserted '+def(block.type).label:'Moved block');
}
addBlock=async function(type){await lpPlace(await freshBlock(type),lpTarget,true)};
function lpOptions(key,label,values,value){return '<label>'+label+'<select data-lp="'+key+'">'+values.map(([k,n])=>'<option value="'+k+'"'+(String(value)===k?' selected':'')+'>'+n+'</option>').join('')+'</select></label>'}
function lpInput(key,label,value,type='text',min='',max='',step='1'){return '<label>'+label+(type==='range'?'<output>'+esc(value)+'</output>':'')+'<input data-lp="'+key+'" aria-label="'+label+'" type="'+type+'" value="'+esc(value)+'"'+(type==='range'?' min="'+min+'" max="'+max+'" step="'+step+'"':'')+'></label>'}
// Rebuilding the panel used to shut every open section and drop the caret,
// because the fields are moved into "More block settings" after focus returns.
var lpInspector=renderInspector,lpPanel='';
renderInspector=function(){
 const body=el.edInspBody,context=JSON.stringify([S.tab,S.selectedId]),same=context===lpPanel;
 lpPanel=context;
 if(!same||S.tab!=='block')return lpBuildInspector();
 const name=d=>d.querySelector('summary')?.textContent,top=body.scrollTop;
 const open=new Map([...body.querySelectorAll('details')].map(d=>[name(d),d.open]));
 const from=body.contains(document.activeElement)?document.activeElement:null;
 const key=from&&['data-k','data-lp','data-in'].find(k=>from.hasAttribute(k));
 const value=key&&from.getAttribute(key);
 const start=from?.selectionStart,end=from?.selectionEnd;
 lpBuildInspector();
 body.querySelectorAll('details').forEach(d=>{if(open.has(name(d)))d.open=open.get(name(d))});
 const to=key&&[...body.querySelectorAll('['+key+']')].find(n=>n.getAttribute(key)===value);
 if(to){
   to.focus({preventScroll:true});keepTyped(from,to);
   if(typeof start==='number'&&to.setSelectionRange)try{to.setSelectionRange(start,end)}catch{}
 }
 body.scrollTop=top;
};
function lpBuildInspector(){lpInspector();const b=findBlock(S.selectedId);if(!b||S.tab!=='block')return;const p=b.pilot||{},st=p.stamp||{},c=p.countdown||{},size=(S.config.SIZES.find(s=>s.key===b.size)||S.config.SIZES[1]);const box=document.createElement('div');box.className='lp-controls';
box.innerHTML='<span class="lp-pill">This page only</span><details><summary style="margin-top:14px">Layout & spacing</summary>'+lpInput('spaceAbove','Space above',p.spaceAbove??b.spaceAbove,'range',0,160)+lpInput('spaceBelow','Space below',p.spaceBelow??b.spaceBelow,'range',0,160)+lpInput('head','Heading size',p.head??(b.type==='hero'?size.hero:size.head),'range',20,80)+lpInput('body','Body size',p.body??size.body,'range',12,26)+lpInput('line','Line height',p.line??1.6,'range',1.1,2.3,.05)+'<button type="button" data-lp-action="columns">'+(p.layout?'Return this block to full width':'Place in two columns')+'</button>'+ '<button type="button" data-lp-action="overlay">Card over background</button>'+ (p.layout?lpOptions('mode','Section layout',[['columns','Side-by-side columns'],['overlay','Card over background']],p.layout.mode||'columns')+(p.layout.mode==='overlay'?'':lpInput('ratio','Left column width (%)',p.layout.ratio,'range',25,75))+lpOptions('column','Move this block to',(p.layout.mode==='overlay'?[['0','Background area'],['1','Card area']]:[['0','Left column'],['1','Right column']]),p.layout.column)+(p.layout.mode==='overlay'?'':lpOptions('reverse','Mobile stacking',[['false','Left column first'],['true','Right column first']],String(p.layout.reverse))):'')+'</details>';
if(p.layout?.mode==='overlay')box.innerHTML+='<details open><summary>Overlapping card</summary>'+lpOptions('position','Card position',[['left','Left'],['center','Center'],['right','Right']],p.layout.position||'right')+lpOptions('placement','Card placement',[['edge','Across bottom edge'],['inside','Inside background']],p.layout.placement||'edge')+lpInput('offsetX','Horizontal offset',p.layout.offsetX||0,'range',-500,500)+lpInput('offsetY','Vertical offset',p.layout.offsetY||0,'range',-400,400)+lpInput('overlap','Overlap amount',p.layout.overlap??64,'range',0,160)+lpInput('cardWidth','Card width (%)',p.layout.cardWidth??40,'range',25,90)+lpInput('padding','Card padding',p.layout.padding??24,'range',0,64)+lpInput('radius','Card corners',p.layout.radius??16,'range',0,40)+lpInput('cardColor','Card background',p.layout.cardColor||'#ffffff','color')+lpOptions('shadow','Card shadow',[['true','Soft shadow'],['false','None']],String(p.layout.shadow!==false))+'<small>Drag blocks into Add card content. On tablet and phone the card stacks below the background.</small></details>';
box.innerHTML+='<details><summary>Stamp design</summary>'+lpInput('stampText','Stamp wording',b.stamp||'')+lpOptions('stamp.shape','Shape',[['original','Original stamp'],['badge','Rounded badge'],['ribbon','Ribbon'],['label','Small label'],['banner','Top banner']],st.shape||'original')+lpInput('stamp.size','Stamp size',st.size||14,'range',10,30)+lpInput('stamp.mobileSize','Mobile stamp size',st.mobileSize||12,'range',10,24)+lpInput('stamp.rotation','Rotation',st.rotation||0,'range',-20,20)+lpInput('stamp.x','Horizontal placement',st.x??75,'range',0,100)+lpInput('stamp.y','Vertical placement',st.y??4,'range',0,100)+lpOptions('stamp.visibility','Visibility',[['always','Always'],['before','Before countdown ends'],['window','Date range']],st.visibility||'always')+lpInput('stamp.from','Show from (church time)',st.from||'','datetime-local')+lpInput('stamp.until','Hide after (church time)',st.until||'','datetime-local')+'<small>Existing stamp colors and pulse remain below. Drag an enabled custom stamp on the page to move it.</small></details>';
if(b.type==='countdown'||b.type==='photobanner')box.innerHTML+='<details open><summary>Countdown design</summary><small>The original event/date source controls remain below. No event connection is replaced.</small>'+lpOptions('countdown.layout','Countdown layout',[['tiles','Number tiles'],['inline','Compact inline'],['days','Days only'],['card','Inset card']],c.layout||'tiles')+lpOptions('countdown.seconds','Time units',[['false','Days, hours, minutes'],['true','Include seconds']],String(c.seconds||false))+lpOptions('countdown.ending','When the countdown ends',[['message','Show a message'],['button','Show a linked button'],['hide','Hide countdown']],c.ending||'message')+lpInput('countdown.duration','Event duration (minutes)',c.duration??120,'number')+lpInput('countdown.nowText','Happening now message',c.nowText||'We’re gathering now.')+lpInput('countdown.endText','Finished message',c.endText||'Thank you for joining us.')+lpInput('countdown.buttonText','Button text',c.buttonText||'See what’s next')+lpInput('countdown.url','Button link (page path or URL)',c.url||'')+lpOptions('countdown.newTab','Open destination',[['false','Same tab'],['true','New tab']],String(c.newTab||false))+'<small>Use the toolbar’s Before / Now / Finished preview to try these states. Dates use America/Chicago.</small></details>';
const more=document.createElement('details');more.className='lp-more';const summary=document.createElement('summary');summary.textContent='More block settings';more.appendChild(summary);while(el.edInspBody.firstChild)more.appendChild(el.edInspBody.firstChild);el.edInspBody.appendChild(more);el.edInspBody.prepend(box);
if(b.type==='connectsignup'){
 const eventField=more.querySelector('#edConnectEvent')?.closest('.ed-sec');
 if(eventField)el.edInspBody.prepend(eventField);
}
// The files ARE these blocks, so the list and its Add button come first.
if(b.type==='download'||b.type==='documents'){
 const files=more.querySelector('[data-rows=item]')?.closest('.ed-sec');
 if(files)el.edInspBody.prepend(files);
}
box.querySelector('[data-lp-action=columns]').onclick=async()=>{pushHistory();if(p.layout)delete lpP(b).layout;else lpP(b).layout={group:'g'+Date.now().toString(36),column:0,ratio:60,reverse:false};await rerender();renderInspector();lpFinish('Changed layout')};
box.querySelector('[data-lp-action=overlay]').onclick=async()=>{pushHistory();const group=p.layout?.group||('g'+Date.now().toString(36));if(!p.layout)lpP(b).layout={group,column:0,ratio:60,reverse:false};S.blocks.filter(x=>x.pilot?.layout?.group===group).forEach(x=>Object.assign(x.pilot.layout,{mode:'overlay',position:'right',placement:'edge',overlap:64,cardWidth:40,padding:24,radius:16,shadow:true,cardColor:'#ffffff'}));await rerender();renderInspector();lpFinish('Added overlapping card layout')};
box.querySelectorAll('[data-lp]').forEach(input=>{let started=false;const mutate=()=>{if(!started){pushHistory();started=true}let k=input.dataset.lp,v=input.type==='range'||input.type==='number'?+input.value:input.value;if(k==='stampText')b.stamp=v;else if(['ratio','reverse','mode','position','placement','offsetX','offsetY','overlap','cardWidth','padding','radius','shadow','cardColor'].includes(k)){S.blocks.filter(x=>x.pilot?.layout?.group===b.pilot.layout.group).forEach(x=>x.pilot.layout[k]=['reverse','shadow'].includes(k)?v==='true':v)}else if(k==='column')b.pilot.layout.column=+v;else if(k.includes('.')){const [area,name]=k.split('.');lpP(b)[area]||={};lpP(b)[area][name]=['seconds','newTab'].includes(name)?v==='true':v;}else lpP(b)[k]=v;if(input.previousElementSibling?.tagName==='OUTPUT')input.previousElementSibling.textContent=v;lpRenderDecorations();};input.addEventListener('input',()=>{mutate();scheduleSave()});input.addEventListener('change',async()=>{mutate();started=false;await rerender();if(['mode','column'].includes(input.dataset.lp))renderInspector();lpFinish('Adjusted design')});});
};
function lpTargetAt(e){const slot=e.target.closest('.lp-insert[data-slot]');if(slot)return{group:slot.dataset.group,column:+slot.dataset.slot};const plus=e.target.closest('[data-before]');if(plus)return {id:plus.dataset.before,side:'before'};const n=e.target.closest('.tlcb[data-id]');if(n){const r=n.getBoundingClientRect(),x=(e.clientX-r.left)/r.width;return{id:n.dataset.id,side:x<.2?'left':x>.8?'right':e.clientY<r.top+r.height/2?'before':'after'}}const col=e.target.closest('.lp-column');if(col)return{group:col.dataset.group,column:+col.dataset.column};return null;}
function lpBoot(){
 document.body.classList.add('lp-editor');
 const bar=document.createElement('div');bar.className='lp-tools';bar.innerHTML='<button id="lpPreview">Preview draft</button><button id="lpInsert">＋ Insert</button><button id="lpOutline">☷ Outline</button><button id="lpSettings">Settings</button><button id="lpFocus">Expand canvas</button><span class="lp-fill"></span><label style="font:11px system-ui">Countdown preview <select id="lpPhase"><option value="live">Actual clock</option><option value="before">Before</option><option value="now">Now</option><option value="after">Finished</option></select></label><button id="lpCloseInsert" hidden>Close insert ×</button>';document.querySelector('.ed-body').before(bar);
 document.getElementById('lpPreview').onclick=async()=>{const win=window.open('about:blank','_blank');await flushDraft();if(S.dirty){win?.close();toast('Save the draft before previewing.');return}if(win){win.opener=null;win.location.href='/pages/'+encodeURIComponent(S.slug)+'/preview'}};
 const pal=document.querySelector('.ed-pal');document.querySelector('.ed').appendChild(pal);
 lpSetupSearch(pal);
 el.edPaper.addEventListener('click',lpQuickEdit,true);
 el.edPaper.addEventListener('keydown',e=>{
   if(e.target.matches('.tlcb-btn[data-item]')&&['Enter',' '].includes(e.key)){e.preventDefault();e.target.click()}
 },true);
 document.getElementById('lpInsert').onclick=()=>{if(document.body.classList.contains('lp-inserting'))document.body.classList.remove('lp-inserting');else lpOpenInsert(S.selectedId?{id:S.selectedId,side:'after'}:null)};
 document.getElementById('lpOutline').onclick=()=>{document.body.classList.remove('lp-focus');if(isNarrow())document.body.classList.remove('lp-settings');document.body.classList.toggle('lp-outline');S.blocksOpen=true;el.edBlockRail.classList.remove('ed-rail--shut');fitPaper()};
 document.getElementById('lpSettings').onclick=()=>{if(!S.selectedId && !document.body.classList.contains('lp-settings')){S.tab='page';renderInspector()}if(isNarrow())document.body.classList.remove('lp-outline');document.body.classList.toggle('lp-settings');document.body.classList.remove('lp-focus');fitPaper()};
 document.getElementById('lpFocus').onclick=()=>{document.body.classList.toggle('lp-focus');fitPaper()};
 document.getElementById('lpPhase').onchange=e=>{lpPhase=e.target.value;lpRenderDecorations()};

 el.edHint.querySelector('span').textContent='Insert a block where you need it. Drop beside another block for columns. Tap text, a photo or a button to edit it. Use Settings for design.';
 el.edHint.style.display=S.hint?'':'none';
 const panelPosition=()=>document.body.style.setProperty('--panel-top',bar.getBoundingClientRect().bottom+'px');
 const observer=new ResizeObserver(panelPosition);
 [bar,el.edHint,document.getElementById('edCheck'),document.querySelector('.ed-top')].forEach(node=>observer.observe(node));
 const syncTools=()=>{
   for(const [id,mode] of [['lpInsert','inserting'],['lpOutline','outline'],['lpSettings','settings'],['lpFocus','focus']]){
     const button=document.getElementById(id);
     const on=document.body.classList.contains('lp-'+mode);
     button.setAttribute('aria-pressed',String(on));
     if(mode==='focus')button.textContent=on?'Exit focus':'Expand canvas';
   }
 };
 new MutationObserver(syncTools).observe(document.body,{attributes:true,attributeFilter:['class']});
 syncTools();
 lpRenderDecorations();
 document.getElementById('lpCloseInsert').onclick=()=>document.body.classList.remove('lp-inserting');
 document.addEventListener('keydown',async e=>{
   if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='s'){
     e.preventDefault();
     if(S.savingPage)await savePageMeta();
     await flushDraft();
     toast(S.dirty||S.metaError?'Still unsaved. Check your changes.':'Draft saved');
   }
 });
 el.edPaper.addEventListener('click',e=>{const plus=e.target.closest('.lp-insert');if(plus){e.preventDefault();e.stopImmediatePropagation();lpOpenInsert(plus.dataset.group?{group:plus.dataset.group,column:+plus.dataset.slot}:{id:plus.dataset.before,side:'before'})}},true);
 el.edPaper.addEventListener('dragover',e=>{if(!S.dragType&&!S.dragId)return;const target=lpTargetAt(e);if(!target)return;e.preventDefault();e.stopImmediatePropagation();el.edPaper.querySelectorAll('.lp-target').forEach(x=>x.classList.remove('lp-target'));(e.target.closest('.lp-insert,.tlcb,.lp-column'))?.classList.add('lp-target');say(target.group?'Drop into column':target.side==='left'||target.side==='right'?'Drop '+target.side+' to create columns':'Insert '+target.side);const r=el.edCanvas.getBoundingClientRect();if(e.clientY>r.bottom-70)el.edCanvas.scrollTop+=20;if(e.clientY<r.top+70)el.edCanvas.scrollTop-=20;},true);
 el.edPaper.addEventListener('drop',async e=>{if(!S.dragType&&!S.dragId)return;const t=lpTargetAt(e);if(!t)return;e.preventDefault();e.stopImmediatePropagation();const b=S.dragId?findBlock(S.dragId):await freshBlock(S.dragType),fresh=!S.dragId;if(t.id!==b?.id)await lpPlace(b,t,fresh);clearDrag();el.edPaper.querySelectorAll('.lp-target').forEach(x=>x.classList.remove('lp-target'));},true);
 document.addEventListener('keydown',e=>{if(e.key==='Escape')document.body.classList.remove('lp-inserting')});

 function lpCardShift(group,x,y){S.blocks.filter(b=>b.pilot?.layout?.group===group.dataset.layout).forEach(b=>{b.pilot.layout.offsetX=x;b.pilot.layout.offsetY=y});group.style.setProperty('--lp-card-x',x+'px');group.style.setProperty('--lp-card-y',y+'px')}
 el.edPaper.addEventListener('pointerdown',e=>{
  const handle=e.target.closest('.lp-card-move');if(!handle||e.button!==0)return;
  e.preventDefault();e.stopImmediatePropagation();const group=handle.closest('.lp-overlay'),card=handle.parentElement,r=group.getBoundingClientRect(),cr=card.getBoundingClientRect(),scale=r.width/group.offsetWidth;
  const ref=S.blocks.find(b=>b.pilot?.layout?.group===group.dataset.layout).pilot.layout,ox=ref.offsetX||0,oy=ref.offsetY||0,sx=e.clientX,sy=e.clientY;
  pushHistory();group.classList.add('lp-positioning');
  const move=ev=>{let dx=(ev.clientX-sx)/scale,dy=(ev.clientY-sy)/scale;group.classList.remove('lp-snap-left','lp-snap-center','lp-snap-right');
   const stops=[['left',r.left+24*scale-cr.left],['center',r.left+r.width/2-(cr.left+cr.width/2)],['right',r.right-24*scale-cr.right]];
   for(const [name,d] of stops)if(Math.abs(dx-d/scale)<10){dx=d/scale;group.classList.add('lp-snap-'+name);break}
   lpCardShift(group,Math.max(-500,Math.min(500,Math.round(ox+dx))),Math.max(-400,Math.min(400,Math.round(oy+dy))));
  };
  const up=()=>{document.removeEventListener('pointermove',move);document.removeEventListener('pointerup',up);document.removeEventListener('pointercancel',up);group.classList.remove('lp-positioning','lp-snap-left','lp-snap-center','lp-snap-right');renderInspector();lpFinish('Positioned overlapping card')};
  document.addEventListener('pointermove',move);document.addEventListener('pointerup',up);document.addEventListener('pointercancel',up);
 },true);
 el.edPaper.addEventListener('keydown',e=>{const handle=e.target.closest('.lp-card-move');if(!handle||!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key))return;e.preventDefault();e.stopImmediatePropagation();pushHistory();const group=handle.closest('.lp-overlay'),l=S.blocks.find(b=>b.pilot?.layout?.group===group.dataset.layout).pilot.layout,step=e.shiftKey?10:1;lpCardShift(group,Math.max(-500,Math.min(500,(l.offsetX||0)+(e.key==='ArrowLeft'?-step:e.key==='ArrowRight'?step:0))),Math.max(-400,Math.min(400,(l.offsetY||0)+(e.key==='ArrowUp'?-step:e.key==='ArrowDown'?step:0))));renderInspector();lpFinish('Positioned overlapping card')},true);
 el.edPaper.addEventListener('pointerdown',e=>{const divider=e.target.closest('.lp-divider'),stamp=e.target.closest('.lp-stamp');if(!divider&&!stamp)return;if(stamp?.dataset.shape==='banner')return;e.preventDefault();e.stopImmediatePropagation();pushHistory();const n=divider?divider.closest('.lp-columns'):stamp.closest('.tlcb'),r=n.getBoundingClientRect(),b=stamp?findBlock(n.dataset.id):null;const move=ev=>{if(divider){let ratio=Math.max(25,Math.min(75,Math.round((ev.clientX-r.left)/r.width*100)));S.blocks.filter(x=>x.pilot?.layout?.group===n.dataset.layout).forEach(x=>x.pilot.layout.ratio=ratio);n.style.gridTemplateColumns=\`minmax(0,\${ratio}fr) minmax(0,\${100-ratio}fr)\`;n.style.setProperty('--lp-ratio',ratio+'%');}else{const s=lpP(b).stamp;s.x=Math.max(0,Math.min(100,(ev.clientX-r.left)/r.width*100));s.y=Math.max(0,Math.min(85,(ev.clientY-r.top)/r.height*100));lpRenderDecorations()}};const up=()=>{document.removeEventListener('pointermove',move);document.removeEventListener('pointerup',up);lpFinish('Adjusted placement');renderInspector()};document.addEventListener('pointermove',move);document.addEventListener('pointerup',up);},true);
 el.edPaper.addEventListener('keydown',async e=>{const d=e.target.closest('.lp-divider');if(!d||!['ArrowLeft','ArrowRight'].includes(e.key))return;e.preventDefault();pushHistory();const id=d.closest('[data-layout]').dataset.layout;S.blocks.filter(b=>b.pilot?.layout?.group===id).forEach(b=>b.pilot.layout.ratio=Math.max(25,Math.min(75,b.pilot.layout.ratio+(e.key==='ArrowLeft'?-1:1))));await rerender();lpFinish('Resized columns')});

 // Pointer-based drag supports mice and touch; click-to-insert remains available.
 let suppressClick=false;
 document.addEventListener('click',e=>{if(suppressClick){e.preventDefault();e.stopImmediatePropagation();suppressClick=false}},true);
 document.addEventListener('dragstart',e=>{if(e.target.closest('.ed-chip,[data-act="move"]'))e.preventDefault()},true);
 document.addEventListener('pointerdown',e=>{
  const chip=e.target.closest('.ed-chip[data-type]'),handle=e.target.closest('[data-act="move"]');if(!chip&&!handle)return;if(chip&&isNarrow()&&e.pointerType==="touch")return;
  if(e.button!==0)return;e.preventDefault();const start={x:e.clientX,y:e.clientY},id=handle?.closest('.tlcb')?.dataset.id,type=chip?.dataset.type;let moved=false,target=null,ghost=null;
  function move(ev){if(!moved&&Math.hypot(ev.clientX-start.x,ev.clientY-start.y)<7)return;
   if(!moved){moved=true;document.body.classList.remove('lp-inserting');ghost=document.createElement('div');ghost.className='lp-drag-ghost';ghost.textContent=type?def(type).label:'Move block';document.body.appendChild(ghost)}
   ghost.style.left=(ev.clientX+18)+'px';ghost.style.top=(ev.clientY+15)+'px';const hit=document.elementFromPoint(ev.clientX,ev.clientY);target=hit?lpTargetAt({target:hit,clientX:ev.clientX,clientY:ev.clientY}):null;
   el.edPaper.querySelectorAll('.lp-target').forEach(x=>x.classList.remove('lp-target'));if(target){hit.closest('.tlcb,.lp-insert,.lp-column')?.classList.add('lp-target');ghost.textContent=target.group?'Drop into column':target.side==='left'||target.side==='right'?'Drop '+target.side+' · columns':'Insert '+target.side;}
   const r=el.edCanvas.getBoundingClientRect();if(ev.clientY>r.bottom-65)el.edCanvas.scrollTop+=18;if(ev.clientY<r.top+65)el.edCanvas.scrollTop-=18;
  }
  async function up(){document.removeEventListener('pointermove',move);document.removeEventListener('pointerup',up);document.removeEventListener('pointercancel',cancel);ghost?.remove();el.edPaper.querySelectorAll('.lp-target').forEach(x=>x.classList.remove('lp-target'));if(moved){suppressClick=true;setTimeout(()=>suppressClick=false,350);if(target&&(!id||target.id!==id))await lpPlace(id?findBlock(id):await freshBlock(type),target,!id);else toast('Drop onto a section or an Add here target.')} }
  function cancel(){target=null;up()}
  document.addEventListener('pointermove',move);document.addEventListener('pointerup',up);document.addEventListener('pointercancel',cancel);
 },true);
 lpInsertPoints();fitPaper();lpRenderDecorations();setInterval(lpRenderDecorations,1000);

}

var visualSave=null;
saveDraft=async function(){
 clearTimeout(saveTimer);if(visualSave){await visualSave;if(S.dirty)return saveDraft();return}
 if(!S.dirty)return;
 const snapshot=JSON.stringify(S.blocks);
 visualSave=(async()=>{try{const out=await api(API+'/page/'+encodeURIComponent(S.slug)+'/draft',{method:'POST',body:JSON.stringify({blocks:JSON.parse(snapshot),changes:S.changes,expected_updated_at:S.updatedAt})});S.updatedAt=out.saved_at||S.updatedAt;S.dirty=JSON.stringify(S.blocks)!==snapshot;S.saved=now();S.status=out.status||S.status;renderTop();if(S.dirty)scheduleSave()}catch(err){el.edSaved.textContent='Unsaved';checkMessage('warning','Draft was not saved. '+err.message,()=>saveDraft());throw err}})();
 try{await visualSave}catch(err){return}finally{visualSave=null}
};
var visualApi=api;api=async function(path,opts){
 if(opts?.method==='POST' && path.startsWith(API+'/page/') &&
    ['settings','schedule','restore','delete','unpublish','use-redesign'].includes(path.split('/').pop())){
    opts={...opts,body:JSON.stringify({...JSON.parse(opts.body||'{}'),expected_updated_at:S.updatedAt})};
 }
 if(opts?.body&&path.endsWith('/publish')){if(S.dirty)throw Error('Save your draft before publishing.');const b=JSON.parse(opts.body);b.expected_updated_at=S.updatedAt;opts={...opts,body:JSON.stringify(b)}}
 const out=await visualApi(path,opts);if(out.saved_at)S.updatedAt=out.saved_at;return out;
};
`;
export const VISUAL_EDITOR_CSS = "/* Editor chrome: no persistent left navigation. */\nbody.lp-editor{background:#eef1f3}.lp-editor .ed{height:100dvh;overflow:hidden}.lp-banner{height:32px;background:#e8efec;display:flex;gap:18px;align-items:center;padding:0 22px;font:11px system-ui;color:#547165}.lp-banner button{margin-left:auto;background:transparent;border:0;text-decoration:underline;cursor:pointer}.lp-editor .ed-top{height:65px;background:#fff;border-bottom:1px solid #dfe5ea}.lp-editor .ed-top *{color:#293d50;font-family:system-ui!important}.lp-editor .ed-mark{color:#fff;background:#2d7376}.lp-editor .ed-devices{background:#eff3f5}.lp-editor .ed-devices [aria-pressed=true]{background:#dae9e9}.lp-editor .ed-publish{background:#2d7376!important;color:white!important}.lp-editor .ed-hint{background:#f8fafb;color:#6b7b89;font-family:system-ui}.lp-editor .ed-pages{display:none!important}.lp-editor .ed-rail{display:none}.lp-editor.lp-outline .ed-rail{display:flex;width:230px!important}.lp-editor .ed-insp{display:none;width:310px;background:white}.lp-editor.lp-settings .ed-insp{display:flex}.lp-editor .ed-rail *,.lp-editor .ed-insp *,.lp-editor .ed-modal *{font-family:system-ui!important}.lp-editor .ed-canvas{background:#edf1f3;padding:26px 28px 80px}.lp-editor .ed-paper{box-shadow:0 4px 25px #29405813}.lp-editor .ed-pal{display:none;position:fixed;left:30px;bottom:24px;width:510px;max-width:calc(100vw - 50px);max-height:60vh;overflow:auto;z-index:80;border:1px solid #dce5e8;border-radius:12px;background:#fff;box-shadow:0 14px 50px #1b3b4b30}.lp-editor.lp-inserting .ed-pal{display:block}.lp-editor .ed-pal-h{display:block;padding:14px;color:#31465a}.lp-editor #edPalTabs{flex-wrap:wrap}.lp-editor .ed-pal-scroll{white-space:normal;display:block}.lp-editor .ed-pal-label{display:block;margin-bottom:12px}.lp-editor .ed-pal-toggle{display:none}.lp-editor .ed-pal-chips{display:grid;grid-template-columns:repeat(3,1fr);max-height:none;background:#fff}.lp-editor .ed-chip{display:flex;min-height:76px;padding:13px;justify-content:center;border:1px solid #dce5e8;background:#f7fafb;border-radius:8px;color:#32475a;white-space:normal;font:12px system-ui}.lp-editor .ed-chip:hover{background:#e5f3f1;border-color:#5a979a}.lp-editor .ed-pal button{color:#32475a}.lp-editor .ed-pal [aria-pressed=true]{background:#e4f0ee;color:#276768}.lp-tools{display:flex;gap:8px;background:#fff;padding:10px 22px;border-bottom:1px solid #dce3e8;align-items:center}.lp-tools button,.lp-tools select{font:12px system-ui;padding:8px 12px;border:1px solid #dbe3e7;border-radius:6px;color:#48616d;background:white;cursor:pointer}.lp-tools .lp-fill{flex:1}.lp-controls{padding:16px;margin-bottom:18px;border:1px solid #d9e5e4;border-radius:10px;background:#f4f8f7}.lp-controls summary{cursor:pointer;font-weight:650}.lp-controls label{display:block;font:12px system-ui;margin:15px 0}.lp-controls select,.lp-controls input:not([type=checkbox]){display:block;width:100%;margin-top:7px;border:1px solid #ccdada;border-radius:5px;padding:7px;background:white;color:#344e57}.lp-controls input[type=range]{padding:0;accent-color:#347d80}.lp-controls small{font-size:11px;color:#72868d;line-height:1.6}.lp-controls output{float:right}.lp-controls button{border:1px solid #b4caca;border-radius:5px;padding:8px;background:white;color:#386d70;cursor:pointer}.lp-editor .ed-insp-body{padding:18px}.lp-editor .ed-changes{max-height:100px;overflow:auto}.lp-editor.lp-focus .ed-insp,.lp-editor.lp-focus .ed-rail{display:none}.lp-editor .ed-rail{background:#fff}.lp-editor .ed-row{background:#f8fafb;color:#31465a}.lp-editor .ed-row.is-sel{background:#e0eeed}.lp-editor #edRailToggle{display:none}.lp-editor .ed-mtabs{display:none!important}.lp-editor .ed-boot{font-family:system-ui}.lp-pill{font:10px system-ui;color:#477773;background:#e6f1ef;border-radius:15px;padding:4px 8px}\n@media(max-width:900px){.lp-editor .ed-mid{display:flex!important}.lp-editor .ed-insp{position:fixed;right:0;top:145px;bottom:0;z-index:60;width:310px!important;box-shadow:-5px 0 25px #28445520}.lp-editor .ed-rail{position:fixed;left:0;top:145px;bottom:0;z-index:60;box-shadow:5px 0 25px #28445520}.lp-editor .ed-brand{display:none}.lp-tools{padding:8px;gap:4px;flex-wrap:wrap}.lp-tools button{padding:7px}.lp-banner{font-size:10px;padding:0 10px}.lp-editor .ed-canvas{padding:20px 12px}.lp-editor .ed-crumb{display:none}}\n.lp-drag-ghost{position:fixed;z-index:99999;pointer-events:none;background:#2d7376;color:white;padding:12px 18px;border-radius:8px;box-shadow:0 6px 20px #234c5533;font:13px system-ui}.lp-editor .ed-chip,.lp-editor [data-act=move]{touch-action:none}.lp-column .tlcb-media{max-height:340px}.lp-column .tlcb-media img{max-height:340px}.lp-editor .ed-mid,.lp-editor .ed-paper,.lp-editor .tlcb-page{min-width:0}.lp-editor .ed-paper{max-width:100%}.lp-column .tlcb-stack,.lp-column .tlcb-grid{min-width:0}\n.lp-more>summary{padding:14px 0;font:600 13px system-ui;color:#45656e;cursor:pointer}.lp-controls details+details{border-top:1px solid #d7e3e1;margin-top:18px;padding-top:18px}\n.lp-editor .ed-paper{max-width:none}@media(max-width:900px){.lp-editor .ed-paper{max-width:100%}}\n" + `
.lp-editor .ed-paper :is(.tlcb-hero,.tlcb-pb,.tlcb-media) [data-act=photo]{display:inline-block;position:absolute;top:10px;right:10px;z-index:3;font:600 13px system-ui;color:#103e58;background:#fff;padding:7px 10px;border:1px solid #adc2cc;border-radius:7px}
.lp-editor .ed-paper .tlcb-media{cursor:pointer}
.lp-editor #lpSearch{display:block;width:100%;font:15px system-ui;padding:9px 12px;border:1px solid #adc2cc;border-radius:8px;margin-bottom:8px}
.lp-editor #edPalTabs{flex-wrap:wrap}
.lp-editor .ed-pal-h{padding-bottom:0}
.lp-editor .ed-chip[data-type]{align-items:center;flex-direction:column;gap:5px;padding:8px;min-width:0}
.lp-editor .ed-chip svg{pointer-events:none;max-width:100%}
.lp-editor .ed-pal-chips{grid-template-columns:repeat(3,minmax(0,1fr));overflow:visible}
.lp-editor .ed-pal-chips .ed-note{grid-column:1/-1}
.lp-editor .ed-paper :is(.tlcb-btn[data-item],.tlcb-media img,.tlcb-gallery img){cursor:pointer}
.lp-editor .ed-paper :is(.tlcb-btn[data-item],.tlcb-media img,.tlcb-gallery img):hover{outline:3px solid #52aaa0;outline-offset:3px}
.lp-quick{width:min(360px,90vw);padding:20px;border:0;border-radius:14px;color:#123b53;font:16px system-ui}
.lp-quick::backdrop{background:#10273766}
.lp-quick form,.lp-quick label{display:grid;gap:12px;min-width:0}
.lp-quick label{font-size:14px;gap:5px}
.lp-quick :is(input,select){width:100%;min-width:0;border:1px solid #abc1cc;border-radius:8px;padding:10px;font:16px system-ui;box-sizing:border-box}
.lp-quick small{color:#884911}
.lp-quick footer{display:flex;justify-content:flex-end;gap:10px}
.lp-quick button{padding:10px 16px;border:0;border-radius:8px;cursor:pointer;font:600 14px system-ui}
.lp-quick button[type=submit]{background:#103e58;color:white}
@media(max-width:620px){
 .lp-editor .ed-pal{left:8px;bottom:8px;max-width:calc(100vw - 16px);max-height:75dvh}
 .lp-editor .ed-pal-chips{grid-template-columns:repeat(2,minmax(0,1fr))}
 .lp-editor .ed-chip[data-type]{touch-action:pan-y}
 .lp-editor .ed-pal-tab{padding:7px 8px}
}
`;
