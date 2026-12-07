// The landing page walkthrough: starts on a clean Mac desktop, launches Draft with ⌥ . into a
// blank draft, runs through a fast brain dump, side-by-side versions, marking ready, live Zo Cloud
// auto-sync (both up to Zo and down from Zo), appearance, and asking Draft to build a custom feature.
import {EditorView} from '@codemirror/view';
import {TOUR} from './store';

export const OPENING='My custom writing app';
const ease=(t:number)=>t*t*(3-2*t);
type Point={x:number;y:number};
type DesktopState={window?:'closed'|'open'|'restarting';launchHud?:'hidden'|'shown'|'pressed';sync?:'idle'|'syncing'|'synced';syncLabel?:string};
export type TourActions={
  reset:()=>void;
  finishUpdate:()=>void;
  startSync:(pending?:number)=>void;
  finishSync:()=>void;
  receiveRemoteDraft:()=>void;
};

export class Tour{
  private controller?:AbortController;
  private paused=false;
  private scene='Launch';
  private headline=OPENING;
  private position:Point={x:560,y:360};
  private caret?:HTMLElement;
  private reduced=matchMedia('(prefers-reduced-motion: reduce)').matches;
  constructor(private actions:TourActions){}

  private announce(){window.dispatchEvent(new CustomEvent('draft-demo-scene',{detail:{scene:this.scene,headline:this.headline,state:this.paused?'paused':'playing'}}));}
  private pointer(kind:string,point?:Point){window.dispatchEvent(new CustomEvent('draft-demo-pointer',{detail:{kind,...point}}));}
  private desktop(detail:DesktopState){window.dispatchEvent(new CustomEvent('draft-demo-desktop',{detail}));}
  pause(){if(!this.controller)return;this.paused=true;this.caret?.style.setProperty('animation-play-state','paused');this.announce();}
  play(){
    if(this.controller){this.paused=false;this.caret?.style.setProperty('animation-play-state','running');this.announce();return;}
    this.paused=false;const controller=new AbortController();this.controller=controller;
    void this.loop(controller.signal).catch(error=>{
      if(controller.signal.aborted)return;
      console.error(error);this.controller=undefined;this.paused=true;this.headline=OPENING;this.pointer('hide');this.desktop({window:'open',launchHud:'hidden',sync:'idle',syncLabel:'Zo Cloud'});this.announce();
    });
  }
  replay(autoplay=true){
    this.controller?.abort();this.controller=undefined;this.cleanup();this.pointer('reset');
    if(autoplay){this.play();return;}
    this.paused=true;this.actions.reset();this.desktop({window:'open',launchHud:'hidden',sync:'idle',syncLabel:'Zo Cloud'});this.scene='Launch';this.headline=OPENING;this.announce();
  }

  private animate(duration:number,update:(progress:number)=>void,signal:AbortSignal){
    return new Promise<void>((resolve,reject)=>{
      if(signal.aborted){reject(signal.reason);return;}
      let elapsed=0,last=performance.now(),frame=0;
      const abort=()=>{cancelAnimationFrame(frame);reject(signal.reason);};
      const tick=(now:number)=>{
        const delta=Math.min(48,now-last);last=now;
        if(!this.paused){elapsed+=delta;const progress=duration?Math.min(1,elapsed/duration):1;update(progress);if(progress===1){signal.removeEventListener('abort',abort);resolve();return;}}
        frame=requestAnimationFrame(tick);
      };
      signal.addEventListener('abort',abort,{once:true});frame=requestAnimationFrame(tick);
    });
  }
  private wait(ms:number,signal:AbortSignal){return this.animate(ms,()=>{},signal);}
  private async until<T>(find:()=>T|null|undefined|false,signal:AbortSignal,limit=8000):Promise<T>{
    for(let elapsed=0;elapsed<limit;elapsed+=80){const found=find();if(found)return found;await this.wait(80,signal);}
    throw Error('The walkthrough could not reach its next step.');
  }
  private async step(scene:string,headline:string,signal:AbortSignal,pause=180){this.scene=scene;this.headline=headline;this.announce();await this.wait(pause,signal);}
  private async move(point:Point,signal:AbortSignal,duration=320,onProgress?:(progress:number)=>void){
    const from={...this.position},dx=point.x-from.x,dy=point.y-from.y,arc=Math.min(12,Math.hypot(dx,dy)*.02);
    await this.animate(this.reduced?0:duration,t=>{const p=ease(t);this.position={x:from.x+dx*p,y:from.y+dy*p-Math.sin(Math.PI*p)*arc};this.pointer('move',this.position);onProgress?.(p);},signal);
  }
  private center(element:Element):Point{const r=element.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};}
  private async press(element:Element,signal:AbortSignal,act:()=>void){
    await this.move(this.center(element),signal);await this.wait(55,signal);
    this.pointer('press');await this.wait(65,signal);act();this.pointer('release');await this.wait(150,signal);
  }
  private click(element:Element,signal:AbortSignal){return this.press(element,signal,()=>(element as HTMLElement).click());}
  private button(label:string){return [...document.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')].find(b=>b.textContent?.trim()===label&&b.getClientRects().length);}
  private inboxRow(title:string){return [...document.querySelectorAll<HTMLElement>('.inbox-row')].find(r=>r.querySelector('.inbox-title')?.textContent?.trim()===title);}
  // Types into a text field the app controls smoothly at a steady rate independent of frame cadence.
  private async fill(field:HTMLTextAreaElement|HTMLInputElement,text:string,signal:AbortSignal){
    const set=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field),'value')!.set!;
    let typed=0;
    await this.animate(this.reduced?0:text.length*14,p=>{
      const next=Math.round(text.length*p);
      if(next>typed){typed=next;set.call(field,text.slice(0,typed));field.dispatchEvent(new Event('input',{bubbles:true}));}
    },signal);
  }
  private menuItem(label:string){return [...document.querySelectorAll<HTMLButtonElement>('.context-menu button:not(:disabled)')].find(b=>b.textContent?.trim()===label);}

  // A keyboard shortcut, shown as a glass chip at the bottom of the window while it runs.
  private async shortcut(keys:string[],label:string,init:KeyboardEventInit,signal:AbortSignal){
    const chip=document.createElement('div');chip.className='tour-keys';chip.setAttribute('aria-hidden','true');
    for(const key of keys){const k=document.createElement('kbd');k.textContent=key;chip.append(k);}
    const text=document.createElement('span');text.textContent=label;chip.append(text);document.body.append(chip);
    try{
      await this.wait(20,signal);chip.classList.add('is-shown');await this.wait(260,signal);
      window.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,cancelable:true,...init}));
      await this.wait(280,signal);chip.classList.remove('is-shown');await this.wait(120,signal);
    }finally{chip.remove();}
  }

  // A brief glass status chip inside the window when an update arrives from Zo Cloud.
  private async syncToast(title:string,detail:string,signal:AbortSignal,hold=1400){
    const chip=document.createElement('div');chip.className='tour-sync-chip';chip.setAttribute('aria-hidden','true');
    chip.innerHTML=`<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg><span></span><small></small>`;
    chip.querySelector('span')!.textContent=title;chip.querySelector('small')!.textContent=detail;
    document.body.append(chip);
    try{
      await this.wait(25,signal);chip.classList.add('is-shown');await this.wait(hold,signal);
      chip.classList.remove('is-shown');await this.wait(200,signal);
    }finally{chip.remove();}
  }

  private editor(index:number){
    const element=document.querySelectorAll('.version-column .cm-editor')[index];
    const view=element&&EditorView.findFromDOM(element as HTMLElement);if(!view)throw Error('The walkthrough editor is unavailable.');return view;
  }
  // Types into an editor briskly at a smooth frame-independent rate, with a blinking caret drawn over the text.
  private async type(view:EditorView,text:string,signal:AbortSignal,replace=false,msPerChar=11){
    const caret=document.createElement('span');caret.className='tour-caret';caret.setAttribute('aria-hidden','true');
    this.caret=caret;document.body.append(caret);document.body.classList.add('tour-is-typing');this.pointer('hide');
    const place=()=>{const at=view.coordsAtPos(view.state.selection.main.head);if(at){caret.style.transform=`translate3d(${at.left}px,${at.top}px,0)`;caret.style.height=`${Math.max(14,at.bottom-at.top)}px`;}};
    try{
      if(!replace)view.dispatch({selection:{anchor:view.state.doc.length}});
      place();await this.wait(110,signal);
      let typed=0;
      await this.animate(this.reduced?0:text.length*msPerChar,p=>{
        const next=Math.round(text.length*p);
        if(next>typed){
          const chunk=text.slice(typed,next);typed=next;
          const {from,to}=view.state.selection.main;
          view.dispatch({changes:{from,to,insert:chunk},selection:{anchor:from+chunk.length},userEvent:'input.type',scrollIntoView:true});
          place();
        }
      },signal);
      await this.wait(130,signal);
    }finally{this.cleanupCaret(caret);}
  }
  private cleanupCaret(caret?:HTMLElement){caret?.remove();if(!caret||this.caret===caret){this.caret=undefined;document.body.classList.remove('tour-is-typing');}}
  private cleanup(){this.cleanupCaret(this.caret);document.querySelectorAll('.tour-keys,.tour-sync-chip').forEach(e=>e.remove());}

  // Opens a copy of the version you are in beside it, then selects all of it and types a rewrite.
  private async newVersion(index:number,text:string,signal:AbortSignal){
    await this.shortcut(['⌘','T'],'New version',{key:'t',metaKey:true},signal);
    await this.until(()=>document.querySelectorAll('.version-column').length===index+1,signal);
    await this.wait(140,signal);
    const view=this.editor(index),end=view.state.doc.length,start=view.coordsAtPos(0),stop=view.coordsAtPos(end);
    if(!start||!stop)throw Error('The walkthrough text is outside the window.');
    await this.move({x:start.left,y:(start.top+start.bottom)/2},signal,280);
    this.pointer('press');
    await this.move({x:stop.left,y:(stop.top+stop.bottom)/2},signal,360,p=>view.dispatch({selection:{anchor:0,head:Math.round(end*p)}}));
    this.pointer('release');await this.wait(110,signal);
    await this.type(view,text,signal,true,12);
  }
  // Names a version from its tab's right-click menu.
  private async rename(index:number,name:string,signal:AbortSignal){
    const tab=document.querySelectorAll('.version-column:not(.settings-column) .version-tab-pill')[index];
    await this.press(tab,signal,()=>{const at=this.center(tab);tab.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,clientX:at.x,clientY:at.y}));});
    await this.click(await this.until(()=>this.menuItem('Rename'),signal),signal);
    const field=await this.until(()=>document.querySelector<HTMLInputElement>('.version-rename'),signal);
    field.value='';
    let typed=0;
    await this.animate(this.reduced?0:name.length*32,p=>{const next=Math.round(name.length*p);if(next>typed){typed=next;field.value=name.slice(0,typed);}},signal);
    await this.wait(100,signal);
    field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
    await this.wait(160,signal);
  }
  // Switches to a version by pressing its tab, then adds to the end of it.
  private async refine(index:number,text:string,signal:AbortSignal){
    const tab=document.querySelectorAll('.version-column:not(.settings-column) .version-tab-pill')[index];
    await this.press(tab,signal,()=>tab.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true,button:0})));
    await this.until(()=>tab.getAttribute('aria-selected')==='true',signal);
    await this.type(this.editor(index),text,signal);
  }

  private async loop(signal:AbortSignal){
    for(;;){
      // 1. Start on a serene Mac desktop, then press ⌥ . to open Draft immediately with a blank draft.
      this.actions.reset();this.position={x:560,y:360};
      this.pointer('hide');
      this.desktop({window:'closed',launchHud:'hidden',sync:'idle',syncLabel:'Zo Cloud'});
      this.scene='Launch';this.headline=OPENING;this.announce();
      await this.wait(550,signal);

      this.headline='Press ⌥ . from anywhere.';this.announce();
      this.desktop({launchHud:'shown'});
      await this.wait(650,signal);
      this.desktop({launchHud:'pressed'});
      await this.wait(220,signal);
      window.dispatchEvent(new Event('draft:new-draft'));
      await this.until(()=>document.querySelector('.inbox-row.is-active .inbox-title')?.textContent==='Untitled draft',signal);
      this.desktop({window:'open',launchHud:'hidden'});
      await this.wait(420,signal);

      // 2. Brain dump straight into the fresh draft; AI names it once there is enough writing.
      await this.step('Dump','Start with a brain dump.',signal,220);
      await this.type(this.editor(0),TOUR.dump,signal);
      this.actions.startSync(1);
      this.desktop({sync:'syncing',syncLabel:'Syncing to Zo…'});
      const row=await this.until(()=>document.querySelector('.inbox-row.is-active .inbox-title')?.textContent===TOUR.title&&document.querySelector('.inbox-row.is-active'),signal);
      await this.move(this.center(row.querySelector('.inbox-title')!),signal,460);
      await this.wait(420,signal);

      // 3. Spin off versions side by side and refine them.
      await this.step('Versions','Spin off versions side by side.',signal,240);
      await this.newVersion(1,TOUR.clean,signal);
      await this.rename(1,TOUR.cleanName,signal);
      await this.newVersion(2,TOUR.short,signal);
      await this.rename(2,TOUR.shortName,signal);
      await this.step('Refine','Refine them side by side.',signal,220);
      await this.refine(1,TOUR.cleanMore,signal);

      // 4. Mark the draft ready right in the sidebar.
      await this.step('Ready','Mark the one that’s ready.',signal,220);
      const chip=await this.until(()=>document.querySelector('.inbox-row.is-active [data-stage-chip]'),signal);
      await this.click(chip,signal);
      await this.click(await this.until(()=>this.menuItem('Ready'),signal),signal);
      await this.wait(450,signal);

      // 5. Show live Zo Cloud auto-sync in Settings, then receive an incoming synced draft from Zo Cloud.
      this.actions.startSync(1);
      this.desktop({sync:'syncing',syncLabel:'Syncing to Zo…'});
      await this.step('Sync','Auto-syncs with your Zo cloud.',signal,220);
      await this.click(await this.until(()=>document.querySelector('button[aria-label="Settings"]'),signal),signal);
      await this.click(await this.until(()=>document.querySelector('.settings-sidebar [data-section="sync"]'),signal),signal);
      const syncStatus=await this.until(()=>document.querySelector('.zo-sync-status'),signal);
      await this.move(this.center(syncStatus),signal,420);
      await this.wait(850,signal);
      this.actions.finishSync();
      this.desktop({sync:'synced',syncLabel:'Synced with Zo'});
      await this.until(()=>document.querySelector('.zo-sync-status')?.textContent?.includes('Synced with Zo Cloud'),signal);
      await this.wait(850,signal);

      await this.click(await this.until(()=>document.querySelector('button[aria-label="Back to drafts"]'),signal),signal);
      await this.step('Synced','Stays up to date with Zo.',signal,220);
      this.desktop({sync:'syncing',syncLabel:'Updating from Zo…'});
      await this.wait(260,signal);
      this.actions.receiveRemoteDraft();
      this.desktop({sync:'synced',syncLabel:'Synced with Zo'});
      const toast=this.syncToast('Synced from Zo Cloud','/workspace/Draft',signal,1500);
      const remoteRow=await this.until(()=>this.inboxRow(TOUR.remoteTitle),signal);
      await this.click(remoteRow,signal);
      await this.wait(950,signal);
      await toast;
      this.desktop({sync:'idle',syncLabel:'Zo Cloud'});

      // 6. Quick glimpse of Dark mode, then ask Draft for a custom feature and restart into it.
      await this.step('Appearance','Make yourself at home.',signal,220);
      await this.click(await this.until(()=>document.querySelector('button[aria-label="Settings"]'),signal),signal);
      await this.click(await this.until(()=>document.querySelector('.settings-sidebar [data-section="appearance"]'),signal),signal);
      await this.click(await this.until(()=>document.querySelector('[role="radio"][aria-label="Dark"]'),signal),signal);
      await this.wait(850,signal);
      await this.click(await this.until(()=>document.querySelector('[role="radio"][aria-label="Light"]'),signal),signal);
      await this.wait(360,signal);

      await this.step('Customize','Add whatever you need.',signal,220);
      await this.click(await this.until(()=>document.querySelector('.settings-sidebar [data-section="customize"]'),signal),signal);
      const field=await this.until(()=>document.querySelector<HTMLTextAreaElement>('.feature-request textarea'),signal);
      await this.press(field,signal,()=>{});
      await this.fill(field,TOUR.request,signal);await this.wait(180,signal);
      await this.click(await this.until(()=>this.button('Add feature'),signal),signal);
      await this.click(await this.until(()=>this.button('Download update'),signal),signal);
      await this.wait(1200,signal);this.actions.finishUpdate();
      await this.click(await this.until(()=>this.button('Restart to update'),signal),signal);
      await this.until(()=>document.querySelector('.demo-goal'),signal);
      await this.step('Customized','Ask for anything. Draft builds it.',signal,240);
      const goal=await this.until(()=>document.querySelector('.version-column.is-active .demo-goal'),signal),at=this.center(goal);
      await this.move({x:at.x,y:at.y+30},signal,460);await this.wait(1350,signal);

      // 7. Brief closing hold, then smoothly close back to the clean Mac desktop to loop again.
      this.scene='Try';this.headline='Try it on your Mac.';this.announce();this.pointer('hide');
      await this.wait(2100,signal);
      this.desktop({window:'closed',launchHud:'hidden',sync:'idle',syncLabel:'Zo Cloud'});
      await this.wait(550,signal);
    }
  }
}
