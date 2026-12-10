// Host-owned controls stay available even when a personal native interface fails.
import {join,resolve} from 'node:path';
import {readFile} from 'node:fs/promises';
import {Updates} from './updates';
import {exists,within} from './files';
import {writingSchema} from './writing';
import {openExternalLink} from './links';
import type {AgentSelection,UpdateKind} from './types';

export class NativeControl {
  private loading?:Promise<Updates>;
  private recoveryTimer?:ReturnType<typeof setInterval>;
  restart=false;
  constructor(readonly root:string,readonly runtime:string,readonly template:string,readonly packaged=false){}
  // A failed start (such as a missing build) answers that request with its error and is retried next time.
  ready(){return this.loading??=this.initialize().catch(error=>{this.loading=undefined;throw error;});}
  private async initialize(){
    const updates=new Updates(this.root,this.template,join(this.runtime,'node_modules'),process.execPath,{
      appPath:process.env.DRAFT_APP_PATH,bundleId:process.env.DRAFT_BUNDLE_ID??'com.studiofour.draft.native',hostVersion:process.env.DRAFT_HOST_VERSION,nativeRenderer:true,
    });
    await updates.initialize();
    this.recoveryTimer=setInterval(()=>void updates.recoverIfNeeded().then(recovered=>{if(recovered)this.restart=true;}),2000);this.recoveryTimer.unref();
    if(this.packaged)updates.startAutomaticChecks();
    return updates;
  }
  // Writing help from the connected model, in the shape writingSchema names for kind.
  async assist(prompt:unknown,kind:unknown,signal?:AbortSignal):Promise<{response:string;provider:string}>{
    if(typeof prompt!=='string'||prompt.length>100000)throw Error('The writing request is too large.');
    const updates=await this.ready();
    const selection=await updates.defaultSelection();if(!selection)throw Error('Connect Claude Code, Codex, or Gemini in Model settings.');
    const response=await updates.agents.run(selection,prompt,{signal,schema:writingSchema(kind)});
    await updates.rememberConnection(selection.provider);return {response,provider:selection.provider};
  }
  async close(){if(this.recoveryTimer)clearInterval(this.recoveryTimer);(await this.loading?.catch(()=>undefined))?.stopAutomaticChecks();}
  async handle(request:Request):Promise<Response|null>{
    const url=new URL(request.url),path=url.pathname;
    if(!path.startsWith('/api/')&&path!=='/updates'&&!path.startsWith('/host-ui/')&&path!=='/host-updates.js')return null;
    const updates=await this.ready();
    const input=request.method==='POST'?await request.json() as any:{};
    let result:unknown;
    switch(`${request.method} ${path}`){
      case 'GET /api/features':result=updates.view();break;
      case 'GET /api/health':result={version:updates.active.id,restartRequested:this.restart,nativeInstallPlan:updates.state.nativeInstallPlan};break;
      case 'GET /api/providers':result={providers:await updates.providers(url.searchParams.has('refresh')),selection:await updates.defaultSelection()};break;
      case 'POST /api/providers/select':await updates.select(input as AgentSelection);result={saved:true};break;
      case 'POST /api/providers/login':if(!['claude','codex','gemini'].includes(input.provider))throw Error('Choose Claude Code, Codex, or Gemini.');result={providers:await updates.login(input.provider)};break;
      case 'POST /api/features/queue':result=await updates.queue(input);break;
      case 'POST /api/updates/request':result=await updates.request(input.kind as UpdateKind,String(input.request??''),input.featureId);break;
      case 'POST /api/updates/reconnect':result=await updates.reconnect(input.id);break;
      case 'POST /api/updates/discard':await updates.discard(input.id);result={discarded:true};break;
      case 'POST /api/close/ready':case 'POST /api/close/reset':result={ready:true};break;
      case 'POST /api/updates/apply':result=await updates.apply(input.id,true);this.restart=true;break;
      case 'POST /api/updates/confirm':await updates.confirm(input.version);result={confirmed:true};break;
      case 'POST /api/updates/check':result=await updates.checkOfficial(input.background!==true);break;
      case 'POST /api/updates/resolve':result=await updates.resolveOfficial(input.id,input.choices);break;
      case 'POST /api/updates/abort':this.restart=false;await updates.abortActivation();result={restored:true};break;
      case 'POST /api/updates/handoff':result=await updates.handoff(input);break;
      case 'POST /api/updates/handoff/check':result=await updates.checkHandoff(input.id);break;
      case 'POST /api/assist':result=await this.assist(input.prompt,input.kind,request.signal);break;
      case 'POST /api/external':{
        const links:Record<string,string>={claude:'https://claude.com/product/claude-code',codex:'https://developers.openai.com/codex/cli',gemini:'https://antigravity.google',source:'https://github.com/eabnelson/draft'};
        if(!links[input.kind])throw Error('Unknown link.');await openExternalLink(links[input.kind]);result={opened:true};break;
      }
      default:{
        if(request.method!=='GET'||path.startsWith('/api/'))return Response.json({error:'Not found.'},{status:404});
        const base=join(this.runtime,'host-ui');
        const name=path==='/updates'?'host-ui/index.html':path==='/host-updates.js'?'bridge.js':`.${decodeURIComponent(path.slice('/host-ui'.length))}`;
        const file=resolve(base,name);
        if(!within(base,file)||!await exists(file))return new Response('Not found',{status:404});
        const html=file.endsWith('.html');
        return new Response(html?(await readFile(file,'utf8')).replace('</head>','<script src="/host-updates.js" defer></script></head>'):Bun.file(file),{headers:{...(html?{'Content-Type':'text/html; charset=utf-8'}:{}),'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'"}});
      }
    }
    return Response.json(result);
  }
}
