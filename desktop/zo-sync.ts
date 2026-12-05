// Keeps a Mac's drafts and a folder in a Zo workspace in sync, both ways.
//
// Draft uses browser OAuth with a workspace identity, or an existing service-account credential.
// Zo holds the drafts; each Mac keeps a
// working copy so writing never waits on the network. New drafts, edits, archiving and deleting
// travel in both directions. What changed on only one side is taken from that side; writing
// changed on both sides is kept twice rather than lost (see draft-merge.ts). Changes from Zo are
// written through the draft store, behind your own saves, and the window takes them in when it can
// without moving anything under your cursor. Deletes are recoverable: Zo's trash on one side, the
// Recovery folder on the other.
import {moment} from './time';
import {basename,dirname,join} from 'node:path';
import {readdir,readFile,stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {atomicWrite,exists,readJSON} from './files';
import {parseDraft,type Draft,type Version} from '../src/model';
import {mergeDrafts} from './draft-merge';
import type {DraftStore,Place} from './documents';
import {ZoAuth,SignInNeeded,ZO_CLIENT_ID,type Workspace} from './zo-auth';
import {openExternalLink} from './links';

export type ZoConfig={authOrigin:string;apiOrigin:string};
export const ZO:ZoConfig={
  authOrigin:process.env.DRAFT_ZO_AUTH_ORIGIN??'https://auth.zo.computer',
  apiOrigin:process.env.DRAFT_ZO_API_ORIGIN??'https://api.zo.computer',
};
export const DEFAULT_FOLDER='/workspace/Draft';
const CLAIMS='https://zo.computer/claims/system-api';
// Wait for a pause in typing so every keystroke is not a new version in Zo, but never hold
// changes back for long. Quiet cloud checks read one small index, not every folder.
export const QUIET_MS=15_000,MAX_WAIT_MS=120_000,CHECK_MS=120_000,IDLE_CHECK_MS=900_000,AUDIT_MS=1_800_000;
// A folder follows its draft's title once the title has stopped changing for this long, so a title
// taken from a first sentence being typed doesn't rename the folder at every save.
export const RETITLE_MS=300_000;
// A brief name is written once a draft has a few words, and again only when its length has
// changed a lot, as a summary would be.
const NAME_WORDS=5,NAME_LENGTH=60;
export const renameDue=(named:number,words:number)=>words-named>=Math.max(25,named/5)||named-words>=Math.max(25,named/5);
export const SYNC_INDEX='Draft-sync.json';
const IDLE_MS=300_000,ACTIVITY_CHECK_MS=15_000;
const INLINE_WRITE_BYTES=4*1024*1024,REQUEST_BYTES=20*1024*1024;
const TRANSIENT=new Set(['authorization_changed','implementation_unavailable','temporarily_unavailable','unavailable','rate_limited','internal_error','timeout']);
const MEDIA_NAME=/^[a-f0-9]{32}\.(png|jpg|webp|gif)$/,VERSION_NAME=/^v\d+\.md$/;
// A draft's file as sync tracks it, by the draft's ID: <id>.draft/... for live drafts,
// Archive/<id>.draft/... for archived ones. That is also its path on this Mac. In Zo the folder is
// named for the draft instead (see folderName), and remotePath translates.
const REL=/^(Archive\/)?([A-Za-z0-9][A-Za-z0-9._-]{0,150})\.draft\/(draft\.json|name\.json|versions\/v\d+\.md|media\/[a-f0-9]{32}\.(?:png|jpg|webp|gif))$/;
export function parseRel(rel:string):{place:Place;id:string;name:string}|null{const m=REL.exec(rel);return m?{place:m[1]?'archived':'live',id:m[2],name:m[3]}:null;}
const relOf=(id:string,place:Place,name:string)=>`${place==='archived'?'Archive/':''}${id}.draft/${name}`;
// A draft's folder in Zo is named for it, so it reads well there and turns up in search:
// "Hearing loss stat (4b341cd3).draft". The name is a brief one the connected model wrote for the
// draft (name.json beside it), or its title until there is one. The start of the ID keeps two drafts
// with one name apart and tells Draft which draft the folder holds. It follows the name as it changes.
// Folders from earlier versions, named <id>.draft, still work and are renamed on the next full check.
const LEGACY_FOLDER=/^([A-Za-z0-9][A-Za-z0-9._-]{0,150})\.draft$/,TITLED_FOLDER=/^.+ \(([A-Za-z0-9][A-Za-z0-9._-]{0,150})\)\.draft$/;
const TITLE_BYTES=150;
export function folderName(title:string,id:string):string{
  const words=title.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f/\\]+/g,' ').replace(/\s+/g,' ').trim();
  let kept='';for(const char of words){if(Buffer.byteLength(kept+char)>TITLE_BYTES)break;kept+=char;}
  // Cut at a word when a long title is shortened, unless that leaves too little.
  if(kept.length<words.length){const cut=kept.replace(/\s+\S*$/,'');kept=(cut.length>=kept.length/2?cut:kept).replace(/[\s.,;:–—-]+$/,'');}
  return `${kept||'Untitled'} (${id.slice(0,8)}).draft`;
}
// Which draft a folder in Zo holds: its whole ID for an older folder, or the start of it.
function folderKey(name:string):{id:string}|{short:string}|null{
  const legacy=LEGACY_FOLDER.exec(name);if(legacy)return {id:legacy[1]};
  const titled=TITLED_FOLDER.exec(name);return titled?{short:titled[1]}:null;
}

export interface Secrets{get(account:string):Promise<string|null>;set(account:string,value:string):Promise<void>;delete(account:string):Promise<void>}
// The service account's secret lives in the login Keychain. It goes to `security` on stdin, never
// as an argument, so it does not appear in the process list.
export class Keychain implements Secrets{
  constructor(readonly service='Draft Zo sync'){}
  private run(args:string[],input?:string){
    return new Promise<{code:number;out:string}>(resolve=>{
      const child=spawn('/usr/bin/security',args,{stdio:['pipe','pipe','ignore']});let out='';
      child.stdout.on('data',chunk=>out+=chunk);child.once('error',()=>resolve({code:1,out:''}));child.once('exit',code=>resolve({code:code??1,out}));
      child.stdin.end(input??'');
    });
  }
  async get(account:string){const r=await this.run(['find-generic-password','-s',this.service,'-a',account,'-w']);return r.code===0?r.out.replace(/\n$/,''):null;}
  async set(account:string,value:string){
    if(!/^[\w.~+/=-]+$/.test(value)||!/^[\w.-]+$/.test(account))throw Error('That secret has characters Draft can’t store.');
    const r=await this.run(['-i'],`add-generic-password -U -s "${this.service}" -a "${account}" -w "${value}"\n`);
    if(r.code!==0||await this.get(account)!==value)throw Error('Draft couldn’t save the secret to your Keychain.');
  }
  async delete(account:string){const result=await this.run(['delete-generic-password','-s',this.service,'-a',account]);if(result.code!==0&&result.code!==44)throw Error('Draft couldn’t remove the credential from your Keychain. Try again.');}
}

// Freedesktop Secret Service (GNOME Keyring/KWallet), isolated by the same profile account.
// Secrets are piped on stdin; they never appear in process arguments or a plaintext file.
export class SecretService implements Secrets {
  constructor(readonly service='Draft Zo sync'){}
  private run(args:string[],input?:string){return new Promise<{code:number;out:string}>((resolve)=>{
    const child=spawn('secret-tool',args,{stdio:['pipe','pipe','ignore']});let out='';
    const timer=setTimeout(()=>child.kill(),15000);
    child.stdout.on('data',chunk=>{out+=chunk;if(out.length>65536)child.kill();});
    child.stdin.on('error',()=>{});child.once('error',()=>{clearTimeout(timer);resolve({code:1,out:''});});
    child.once('close',code=>{clearTimeout(timer);resolve({code:code??1,out});});child.stdin.end(input??'');
  });}
  private attributes(account:string){return ['service',this.service,'account',account];}
  async get(account:string){const value=await this.run(['lookup',...this.attributes(account)]);return value.code===0?value.out.replace(/\n$/,''):null;}
  async set(account:string,value:string){const result=await this.run(['store','--label=Draft sync',...this.attributes(account)],value);if(result.code!==0||await this.get(account)!==value)throw Error('Unlock your system keyring and install libsecret-tools to connect sync.');}
  async delete(account:string){if(!await this.get(account))return;const result=await this.run(['clear',...this.attributes(account)]);if(result.code!==0)throw Error('Draft couldn’t remove the credential from your system keyring.');}
}

export class ZoError extends Error{constructor(readonly code:string,message:string,readonly transient=false,readonly grantHint?:string){super(message);}}
function grantHint(action:string,details:any):string|undefined{
  if(details?.reason!=='grant_required'||details.action!==action)return;
  const scope=details.scope;
  if(!['workspace','folder','file'].includes(scope?.type)||typeof scope.id!=='string'||!/^[\w-]{1,200}$/.test(scope.id))return;
  return `Zo requires ${action} on ${scope.type} ${scope.id}. Ask your workspace administrator to check Draft’s scoped setup grants, then try again.`;
}
class NeedsCredentials extends Error{}

type FileState={id:string;revision:number;sha:string;md5?:string;size:number;mtime:number};
// No folder yet means connected, waiting for the person to choose where drafts go.
// baseVersions: each draft's versions as both sides last agreed. deleted: drafts deleted on this Mac
// and removed from Zo, and when. cleanup: emptied folders in Zo still to remove. names: each draft's
// folder name in Zo, as last seen or made there.
type IndexChange={change:string;place:Place|'deleted'};
type IndexHead={id:string;revision:number};
type SyncIndex={schemaVersion:1;generation:string;changes:Record<string,IndexChange>};
type PackageDeletion={phase:'trash'|'purge';files:(RemoteFile&{rel:string;trashedRevision?:number})[];attempted:number};
type State={schemaVersion:3;auth?:'oauth';clientId:string;workspaceId:string;workspaceName?:string;subject?:Workspace['subject'];selecting?:'workspace'|'folder';base?:string;baseId?:string;files:Record<string,FileState>;baseVersions?:Record<string,string[]>;deleted?:Record<string,number>;deletion?:PackageDeletion;cleanup?:string[];names?:Record<string,string>;lastSyncedAt?:string;connectedAt:string;indexHead?:IndexHead;pendingIndex?:Record<string,IndexChange>;lastInventoryAt?:number};
type RemoteEntry={id:string;revision:number;updatedAt:number;md5?:string|null};
type KnowledgeEntry={kind:string;path:string;folder?:{name:string};file?:{id:string;revision:number;updated_at?:string};md5?:string|null};
export type SyncStatus={
  state:'off'|'signing-in'|'choose-workspace'|'choose-folder'|'waiting'|'syncing'|'synced'|'needs-credentials'|'error';
  workspace?:string;folder?:string;identity?:string;lastSyncedAt?:string;pending?:number;message?:string;
  /// Where drafts live on this computer, and the last sync in words ("2 minutes ago").
  local?:string;lastSynced?:string;
};
type LocalFile={rel:string;path:string;size:number;mtime:number};
type Stray={moves:{fileId:string;name:string}[];blocked:boolean};
type Titles=Map<string,{title:string;place:Place;mtime:number;brief?:{name:string;words:number}}>;
type RemoteFile={id:string;revision:number};
export type FolderList={path:string|null;parent:string|null;folders:{name:string;path:string}[]};
type Fetch=(input:string,init?:RequestInit)=>Promise<Response>;
// name: asks the connected model for a draft's brief name; without it, folders use titles.
type Options={secrets?:Secrets;config?:ZoConfig;fetch?:Fetch;sleep?:(ms:number)=>Promise<void>;timers?:boolean;now?:()=>number;name?:(text:string)=>Promise<string|null>};

const sha256=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex');
export function workspaceOf(accessToken:string):string{
  try{const claims=JSON.parse(Buffer.from(accessToken.split('.')[1],'base64url').toString('utf8'));const id=claims?.[CLAIMS]?.workspace_id;if(typeof id==='string'&&id)return id;}catch{}
  throw Error('Zo didn’t say which workspace this service account belongs to.');
}
// The .env file Zo downloads for a new credential, or its two values pasted in any order. The block
// from Draft's setup prompt also names the workspace and the folder the agent made for Draft.
export function parseCredentials(text:string):{clientId:string;clientSecret:string;workspaceName?:string;folder?:string}{
  const value=(name:string)=>new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*["']?([^"'\\s]+)["']?\\s*$`,'m').exec(text)?.[1];
  const phrase=(name:string)=>new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=[ \\t]*(.*?)[ \\t]*$`,'m').exec(text)?.[1]?.replace(/^(["'])(.*)\1$/,'$2').trim()||undefined;
  const clientId=value('ZO_SYSTEM_API_CLIENT_ID'),clientSecret=value('ZO_SYSTEM_API_CLIENT_SECRET');
  if(!clientId||!clientSecret)throw Error('Paste the block your agent gave you, or the .env file from Zo. It has ZO_SYSTEM_API_CLIENT_ID and ZO_SYSTEM_API_CLIENT_SECRET.');
  const workspaceName=phrase('ZO_WORKSPACE_NAME')?.slice(0,200),folder=phrase('DRAFT_ZO_FOLDER');
  return {clientId,clientSecret,...workspaceName?{workspaceName}:{},...folder?{folder}:{}};
}
export function normalizeFolder(value:unknown):string{
  const folder=(typeof value==='string'&&value.trim()?value.trim():DEFAULT_FOLDER).replace(/\/+$/,'');
  if(!folder.startsWith('/')||folder.length>1000||folder.split('/').slice(1).some(part=>!part||part==='.'||part==='..')||/[\u0000-\u001f]/.test(folder))throw Error('Use a folder path in Zo such as /workspace/Draft.');
  return folder;
}

export class ZoSync{
  private state:State|null=null;
  private access?:{token:string;expires:number};private exchanging?:Promise<string>;
  private phase:SyncStatus['state']='off';private message?:string;private notice?:string;private pending=0;
  private firstChange=0;private lastChange=0;private timer?:ReturnType<typeof setTimeout>;private sweep?:ReturnType<typeof setTimeout>;
  private lastActivity:number;private foreground=true;private lastCheck=0;private forceScan=false;private paused=false;
  private indexResponse?:IndexHead&{etag?:string};
  private running?:Promise<void>;private again=false;
  private readonly auth:ZoAuth;
  private folderCache=new Map<string,{entries:KnowledgeEntry[];watermark:number;checkedAt:number}>();
  // Each draft's folders in Zo at the last full look, by "<place>:<id>", and the ones besides its own.
  private remoteFolders=new Map<string,Set<string>>();private strays=new Map<string,Map<string,Stray>>();
  // Renames Zo refused this session, by "<id>:<name>", so they aren't tried at every check.
  private refused=new Set<string>();
  // Brief names being written, and the text each draft was last named from this session.
  private naming?:Promise<void>;private named=new Map<string,string>();private readonly name?:(text:string)=>Promise<string|null>;
  private readonly secrets:Secrets;private readonly config:ZoConfig;private readonly fetch:Fetch;private readonly sleep:(ms:number)=>Promise<void>;private readonly timers:boolean;private readonly now:()=>number;
  readonly draftsRoot:string;
  constructor(readonly dataRoot:string,readonly store:DraftStore,options:Options={}){
    this.draftsRoot=store.root;
    this.secrets=options.secrets??(process.platform==='linux'?new SecretService():new Keychain());this.config=options.config??ZO;
    this.fetch=options.fetch??((input,init)=>globalThis.fetch(input,init));this.sleep=options.sleep??(ms=>new Promise(r=>setTimeout(r,ms)));this.timers=options.timers??true;
    this.now=options.now??Date.now;this.lastActivity=this.now();this.name=options.name;
    this.auth=new ZoAuth(dataRoot,this.secrets,this.account,this.config,this.fetch);
  }
  private get statePath(){return join(this.dataRoot,'zo-sync.json');}
  // One Keychain item per data folder, so a test or development copy of Draft never uses the real app's credential.
  private get account(){return `client-${sha256(this.dataRoot).slice(0,16)}`;}
  private get resource(){return `${this.config.apiOrigin}/zo-system-api`;}
  private get stopped(){return ['needs-credentials','signing-in','choose-workspace','choose-folder'].includes(this.phase);}

  async initialize(){
    await this.auth.initialize();
    try{if(await exists(this.statePath)){const value=await readJSON<State>(this.statePath);if([2,3].includes((value as {schemaVersion:number})?.schemaVersion)&&typeof value.clientId==='string'&&typeof value.workspaceId==='string')this.state={...value,schemaVersion:3,files:value.files??{}};}}catch{}
    if(!this.state){if(this.auth.enabled)this.phase='choose-workspace';return;}
    if(this.state.selecting==='workspace'){this.phase=this.auth.enabled?'choose-workspace':'needs-credentials';return;}
    if(!this.state.base||this.state.selecting==='folder'){this.phase='choose-folder';return;}
    this.phase='waiting';this.startSweep();this.schedule(0);
  }
  status():SyncStatus{
    const s=this.state;
    const identity=s?.subject?`${s.subject.type==='user'?'Personal account':'Service account'} (${s.subject.id})`:s&&!s.auth?'Service-account credential':undefined;
    return {state:this.phase,workspace:s?.workspaceName,folder:s?.base,identity:s?.selecting==='workspace'?undefined:identity,lastSyncedAt:s?.lastSyncedAt,lastSynced:s?.lastSyncedAt?moment(s.lastSyncedAt):undefined,local:this.store.root,pending:this.pending||undefined,message:this.message??this.notice};
  }
  // Called after any save. It only notes the change; the upload happens later, off the save path.
  changed(){
    if(!this.state?.base||this.stopped)return;
    const now=this.now();this.lastActivity=now;this.lastChange=now;if(!this.firstChange)this.firstChange=now;
    if(this.phase==='synced')this.phase='waiting';
    if(!this.timer)this.schedule(QUIET_MS);
  }
  syncNow(){if(!this.state)throw Error('Connect a Zo workspace first.');if(!this.state.base)throw Error('Choose a folder in Zo first.');if(this.stopped)throw Error('Connect again with a new credential first.');this.forceScan=true;this.firstChange=this.firstChange||this.now();this.schedule(0);return this.status();}
  activity(reason:'foreground'|'background'|'online'){
    if(reason!=='online')this.foreground=reason==='foreground';
    if(this.foreground)this.lastActivity=this.now();
    if(this.state?.base&&!this.paused&&!this.stopped&&reason!=='background'&&this.now()-this.lastCheck>=ACTIVITY_CHECK_MS)this.schedule(0);
    this.startSweep();return this.status();
  }
  nextCheckDelay(now=this.now()){return this.foreground&&now-this.lastActivity<IDLE_MS?CHECK_MS:IDLE_CHECK_MS;}
  private schedule(ms:number){
    if(!this.timers||this.paused)return;
    clearTimeout(this.timer);
    this.timer=setTimeout(()=>{this.timer=undefined;
      const now=this.now(),quiet=now-this.lastChange>=QUIET_MS,overdue=this.firstChange&&now-this.firstChange>=MAX_WAIT_MS;
      if(ms>0&&!quiet&&!overdue){this.schedule(Math.min(QUIET_MS-(now-this.lastChange),MAX_WAIT_MS-(now-this.firstChange)));return;}
      void this.run(false);
    },ms);
    (this.timer as any)?.unref?.();
  }
  private startSweep(){
    clearTimeout(this.sweep);this.sweep=undefined;
    if(!this.timers||this.paused||!this.state?.base||this.stopped)return;
    this.sweep=setTimeout(()=>{this.sweep=undefined;if(this.firstChange&&this.timer){this.startSweep();return;}void this.run(false);},this.nextCheckDelay());
    (this.sweep as any).unref?.();
  }

  // One pass at a time; a change during a pass runs another one after it.
  run(fullScan=true):Promise<void>{
    this.forceScan||=fullScan;
    if(this.running){this.again=true;return this.running;}
    clearTimeout(this.sweep);this.sweep=undefined;
    this.running=(async()=>{
      do{this.again=false;this.firstChange=0;const full=this.forceScan;this.forceScan=false;await this.pass(full);}while(this.again&&this.state&&!this.stopped&&!this.paused);
    })().finally(()=>{this.running=undefined;this.startSweep();});
    return this.running;
  }
  private async pass(fullScan:boolean){
    const state=this.state;if(!state?.base||this.stopped)return;
    this.phase='syncing';this.message=undefined;this.notice=undefined;
    try{
      await this.identifyLegacySignIn();
      if(state.deletion){
        if(!state.baseId||await this.folderId(state.base,false)!==state.baseId)throw new ZoError('resource_not_found','The selected folder is unavailable.');
        await this.finishDeletion(state);fullScan=true;
      }
      let local=this.worthSaving(state,await this.localFiles());
      const head=await this.checkIndex(state);if(this.state!==state)return;
      this.lastCheck=this.now();
      const localPaths=new Set(local.map(f=>f.rel));
      const localWork=local.some(f=>!state.files[f.rel]||state.files[f.rel].size!==f.size||state.files[f.rel].mtime!==f.mtime)||Object.keys(state.files).some(rel=>parseRel(rel)&&!localPaths.has(rel));
      const audit=!state.lastInventoryAt||this.now()-state.lastInventoryAt>=AUDIT_MS;
      const changed=!head||!state.indexHead||head.id!==state.indexHead.id||head.revision!==state.indexHead.revision;
      let titles=await this.titles(local);
      const inventory=fullScan||audit||changed||localWork||!!state.cleanup?.length||Object.keys(state.pendingIndex??{}).length>0||this.retitleDue(state,titles);
      if(fullScan||audit||changed)this.folderCache.clear();
      // Index entries are hints, never authority to delete writing. Actual changes still
      // use complete folder inventories and the existing revision/merge checks.
      const remote=inventory?await this.remoteFiles(state,local):null;if(this.state!==state)return;
      if(remote)await this.cleanup(state);
      if(remote&&await this.reconcile(state,local,remote)){local=this.worthSaving(state,await this.localFiles());titles=await this.titles(local);}
      if(this.state!==state)return;
      await this.push(state,local,titles);
      if(this.state!==state)return;
      // Folders are tidied and follow their titles only after a full look at Zo, so a name is never guessed.
      if(remote){await this.gather(state,titles);if(this.state!==state)return;await this.retitle(state,titles);if(this.state!==state)return;}
      await this.publishList(state,titles);
      if(this.state!==state)return;
      if(!head||Object.keys(state.pendingIndex??{}).length){
        const published=await this.publishIndex(state,head);
        state.indexHead=published.caughtUp?published.head:head??undefined;
        if(!published.caughtUp)this.again=true;
      }else state.indexHead=head;
      if(inventory)state.lastInventoryAt=this.now();
      // What both sides now agree on, to tell later which side added or removed a version.
      const versions:Record<string,string[]>={};
      for(const file of local.filter(f=>f.rel.endsWith('/draft.json'))){try{const record=await readJSON<{id:string;versions:{id:string}[]}>(file.path);versions[record.id]=record.versions.map(v=>v.id);}catch{}}
      state.baseVersions=versions;
      if(remote){const ids=new Set([...local,...Object.keys(state.files).map(rel=>({rel}))].map(f=>parseRel(f.rel)?.id));state.names=Object.fromEntries(Object.entries(state.names??{}).filter(([id])=>ids.has(id)));}
      const cutoff=Date.now()-90*86_400_000;state.deleted=Object.fromEntries(Object.entries(state.deleted??{}).filter(([,at])=>at>cutoff));
      state.lastSyncedAt=new Date().toISOString();await this.save();
      this.phase=this.firstChange?'waiting':'synced';
      this.startNaming(state);
    }catch(error){
      if(this.state!==state)return;
      this.forceScan=true;
      if(error instanceof NeedsCredentials||error instanceof SignInNeeded){this.phase='needs-credentials';this.message=state.auth==='oauth'?'Your Zo sign-in ended. Connect to Zo again.':'Zo no longer accepts this service account. Connect again with a new credential.';return;}
      this.phase='error';
      const code=error instanceof ZoError?error.code:'';
      if(!(error instanceof ZoError))console.error('Draft sync:',error);
      // Zo answers the same way whether a folder is missing or out of reach.
      this.message=code==='quota_exceeded'?`${state.workspaceName??'Your workspace'} is out of storage. Your drafts are safe on this Mac.`
        :code==='permission_denied'||code==='resource_not_found'?(error instanceof ZoError&&error.grantHint||`Draft can’t access ${state.base}. Check the folder and Draft’s Zo setup grants, then choose Sync now.`)
        :code==='conflict'?'A draft changed in Zo while syncing. Draft will merge it on the next check. Your writing is safe on this Mac.'
        :'Draft couldn’t reach Zo. It will try again soon. Your drafts are safe on this Mac.';
      // Missing access needs a person; anything else is tried again in a minute.
      if(this.timers&&code!=='permission_denied'&&code!=='resource_not_found'){clearTimeout(this.timer);this.timer=setTimeout(()=>{this.timer=undefined;void this.run(false);},60_000);(this.timer as any).unref?.();}
    }finally{this.pending=0;}
  }

  // Each draft package, live and archived: its record, each version as Markdown, and its images.
  // Undo history stays on this Mac.
  private async localFiles():Promise<LocalFile[]>{
    const files:LocalFile[]=[];
    for(const [folder,prefix] of [[this.draftsRoot,''],[join(this.draftsRoot,'Archive'),'Archive/']] as const){
      if(!await exists(folder))continue;
      for(const entry of await readdir(folder,{withFileTypes:true})){
        if(!entry.isDirectory()||!entry.name.endsWith('.draft'))continue;
        const root=join(folder,entry.name);if(!await exists(join(root,'draft.json')))continue;
        const names=['draft.json','name.json'];
        for(const [sub,pattern] of [['versions',VERSION_NAME],['media',MEDIA_NAME]] as const){
          try{for(const name of await readdir(join(root,sub)))if(pattern.test(name))names.push(`${sub}/${name}`);}catch{}
        }
        for(const name of names){const rel=`${prefix}${entry.name}/${name}`;if(!parseRel(rel))continue;try{const info=await stat(join(root,name));if(info.isFile())files.push({rel,path:join(root,name),size:info.size,mtime:info.mtimeMs});}catch{}}
      }
    }
    return files.sort((a,b)=>a.rel.localeCompare(b.rel));
  }
  // A blank draft that was never synced stays on this Mac: Draft opens one on a Mac with no drafts,
  // and it should not follow you to every other Mac.
  private worthSaving(state:State,files:LocalFile[]):LocalFile[]{
    const blank=new Set<string>(),seen=new Map<string,boolean>();
    for(const f of files){const p=parseRel(f.rel)!;const key=`${p.place}:${p.id}`;const empty=(f.rel.endsWith('/draft.json')||(p.name.startsWith('versions/')&&f.size===0))&&!state.files[f.rel];seen.set(key,(seen.get(key)??true)&&empty);}
    for(const [key,empty] of seen)if(empty)blank.add(key);
    return files.filter(f=>{const p=parseRel(f.rel)!;return !blank.has(`${p.place}:${p.id}`);});
  }
  // Enumerate authoritative folder contents. Search indexing is not a sync inventory.
  // Walk only package folders and their versions/media, and refuse an incomplete inventory.
  // Files are keyed by the draft's ID (see parseRel), whatever their folder in Zo is called.
  private async remoteFiles(state:State,local:LocalFile[]):Promise<Map<string,RemoteEntry>|null>{
    const folder=await this.folderId(state.base!,false);
    if(!folder&&state.baseId)throw new ZoError('resource_not_found','The selected folder is unavailable.');
    if(!folder)return null;
    if(state.baseId&&state.baseId!==folder)throw new ZoError('resource_not_found','The selected folder was replaced.');
    state.baseId=folder;
    const base=state.base!,names=state.names??={};
    const known=new Set([...local.map(f=>f.rel),...Object.keys(state.files)].map(rel=>parseRel(rel)?.id).filter(Boolean) as string[]);
    for(const id of Object.keys(names))known.add(id);
    type Package={id:string;place:Place;root:string};type Found=RemoteEntry&{folder:string};
    const found=new Map<string,Found[]>(),folders=new Map<string,Set<string>>();
    const queue:{path:string;package?:Package}[]=[{path:base}];
    for(let index=0;index<queue.length;index++){
      if(index>20_000)throw Error('Too many folders to finish a sync safely.');
      const {path}=queue[index],rel=path===base?'':path.slice(base.length+1),entries=await this.listFolder(path);
      for(const entry of entries)if(!entry.path.startsWith(`${path}/`)||entry.path.slice(path.length+1).includes('/'))throw Error('Zo returned a file outside its folder.');
      let pkg=queue[index].package;
      if(!pkg&&rel!==''&&rel!=='Archive'){
        const name=basename(path),id=await this.folderDraft(name,entries,known);if(!id)continue;
        pkg={id,place:rel.startsWith('Archive/')?'archived':'live',root:path};
        const key=`${pkg.place}:${id}`;folders.set(key,(folders.get(key)??new Set()).add(name));
      }
      for(const entry of entries){
        const child=entry.path.slice(path.length+1);
        if(entry.kind==='folder'){
          if(!pkg&&((rel===''&&child==='Archive')||folderKey(child)))queue.push({path:entry.path});
          else if(pkg&&path===pkg.root&&(child==='versions'||child==='media'))queue.push({path:entry.path,package:pkg});
        }
        if(!entry.file||!pkg)continue;
        const canonical=relOf(pkg.id,pkg.place,entry.path.slice(pkg.root.length+1));if(!parseRel(canonical))continue;
        found.set(canonical,[...found.get(canonical)??[],{id:entry.file.id,revision:entry.file.revision,updatedAt:Date.parse(entry.file.updated_at??'')||0,md5:entry.md5,folder:basename(pkg.root)}]);
      }
    }
    // Normally one folder per draft. Two can appear while another Mac is still on an earlier
    // version, or during a rename; the folder last made or seen here is preferred, and every
    // file still takes part, so nothing in either goes unseen.
    for(const [key,seen] of folders){
      const id=key.slice(key.indexOf(':')+1);
      if(!names[id]||!seen.has(names[id]))names[id]=[...seen].sort((a,b)=>Number(!!LEGACY_FOLDER.exec(a))-Number(!!LEGACY_FOLDER.exec(b)))[0];
    }
    // Files in a draft's other folders are gathered into its own folder (see gather). A file there
    // whose name its own folder already has stays put with its folder, so no writing is set aside.
    const strays=new Map<string,Map<string,Stray>>();
    for(const [key,seen] of folders){const id=key.slice(key.indexOf(':')+1);for(const name of seen)if(name!==names[id])strays.set(key,(strays.get(key)??new Map()).set(name,{moves:[],blocked:false}));}
    for(const [rel,candidates] of found){
      const p=parseRel(rel)!,key=`${p.place}:${p.id}`,away=candidates.filter(c=>c.folder!==names[p.id]);
      for(const c of away){const stray=strays.get(key)!.get(c.folder)!;if(away.length<candidates.length||away.length>1)stray.blocked=true;else stray.moves.push({fileId:c.id,name:p.name});}
    }
    this.strays=strays;
    const files=new Map<string,RemoteEntry>();
    for(const [rel,candidates] of found){
      const id=parseRel(rel)!.id,mine=state.files[rel]?.id;
      const entry=candidates.find(c=>c.id===mine)??candidates.find(c=>c.folder===names[id])??candidates.reduce((a,b)=>b.updatedAt>a.updatedAt?b:a);
      const known=state.files[rel];
      // A metadata-only revision can be acknowledged without downloading unchanged bytes.
      if(known?.id===entry.id&&known.md5&&entry.md5===known.md5)known.revision=entry.revision;
      files.set(rel,{id:entry.id,revision:entry.revision,updatedAt:entry.updatedAt,md5:entry.md5});
    }
    this.remoteFolders=folders;
    return files;
  }
  // The draft a folder in Zo holds. The start of an ID that only one known draft has settles it;
  // otherwise the folder's draft.json says, as for a draft first made on another Mac.
  private async folderDraft(name:string,entries:KnowledgeEntry[],known:Set<string>):Promise<string|null>{
    const key=folderKey(name);if(!key)return null;
    if('id' in key)return key.id;
    const matches=[...known].filter(id=>id.startsWith(key.short));
    if(matches.length===1&&matches[0].slice(0,8)===key.short)return matches[0];
    const record=entries.find(e=>e.file&&basename(e.path)==='draft.json');if(!record?.file)return null;
    const text=(await this.download(record.file.id)).bytes.toString('utf8');
    let id:unknown;try{id=JSON.parse(text)?.id;}catch{return null;}
    if(typeof id!=='string'||id.slice(0,8)!==key.short||!parseRel(relOf(id,'live','draft.json')))return null;
    known.add(id);return id;
  }
  // Where a tracked file is in Zo: in the draft's named folder, or the older <id>.draft one.
  private remotePath(state:State,rel:string):string{
    const p=parseRel(rel);if(!p)return `${state.base}/${rel}`;
    return `${state.base}/${p.place==='archived'?'Archive/':''}${state.names?.[p.id]??`${p.id}.draft`}/${p.name}`;
  }
  private async listFolder(path:string):Promise<KnowledgeEntry[]>{
    const key=`${this.state!.workspaceId}:${path}`,cached=this.folderCache.get(key);
    // Discover packages and subfolders every pass. Content-only folders use overlapping
    // timestamp polls between complete inventories, which also discover deletes and moves.
    const incremental=/\.draft\/(versions|media)$/.test(path)&&cached&&cached.watermark>0&&Date.now()-cached.checkedAt<5*60_000;
    const entries:KnowledgeEntry[]=[],seen=new Set<string>();let cursor:string|undefined;
    for(let page=0;page<500;page++){
      const result=await this.invoke<{entries:KnowledgeEntry[];next_cursor:string|null}>('zo.kb.list',{path,details:true},1,{limit:100,...incremental?{filter:{updated_after:new Date(cached.watermark-5000).toISOString()}}:{},...cursor?{cursor}:{}});
      entries.push(...result.entries);
      if(!result.next_cursor){
        const merged=incremental?new Map(cached.entries.map(e=>[e.file?.id??e.path,e])):new Map<string,KnowledgeEntry>();
        for(const entry of entries)merged.set(entry.file?.id??entry.path,entry);
        const result=[...merged.values()],watermark=Math.max(0,...result.map(e=>Date.parse(e.file?.updated_at??'')||0));
        this.folderCache.set(key,{entries:result,watermark,checkedAt:incremental?cached.checkedAt:Date.now()});return result;
      }
      if(seen.has(result.next_cursor))throw Error('Zo repeated a folder page. Sync will try again.');
      cursor=result.next_cursor;seen.add(cursor);
    }
    throw Error('Zo returned an incomplete folder listing. Sync will try again.');
  }
  private async changedHere(state:State,file:LocalFile|undefined):Promise<boolean>{
    if(!file)return false;const known=state.files[file.rel];if(!known)return true;
    if(known.size===file.size&&known.mtime===file.mtime)return false;
    try{return sha256(await readFile(file.path))!==known.sha;}catch{return true;}
  }
  // Zo's search can lag a little behind its files, so a file missing from it is checked by ID
  // before Draft treats it as removed.
  private async goneFromZo(state:State,rels:string[]):Promise<boolean>{
    for(const rel of rels){
      const known=state.files[rel];if(!known)continue;
      try{const file=await this.invoke<{deleted_at?:string|null}>('zo.file.get_metadata',{file_id:known.id});if(!file.deleted_at)return false;}
      catch(error){if(!(error instanceof ZoError&&error.code==='resource_not_found'))throw error;}
    }
    return true;
  }

  // Bring each draft's two copies together: deleted, archived, or changed on either side. Writes
  // to this Mac go through the draft store, so they wait their turn behind your own saves.
  private async reconcile(state:State,localList:LocalFile[],remote:Map<string,RemoteEntry>):Promise<boolean>{
    const group=(rels:Iterable<string>)=>{const m=new Map<string,string[]>();for(const rel of rels){const p=parseRel(rel);if(p)m.set(p.id,[...m.get(p.id)??[],rel]);}return m;};
    const local=new Map(localList.map(f=>[f.rel,f])),L=group(local.keys()),R=group(remote.keys()),K=group(Object.keys(state.files));
    const placeOf=(rels:string[])=>rels.length?parseRel(rels[0])!.place:null;
    const deletedHere=await this.store.deletedIds();state.deleted??={};
    let touched=false;const goneThere:string[]=[];
    for(const id of new Set([...L.keys(),...R.keys(),...K.keys()])){
      if(this.state!==state)return touched;
      const l=L.get(id)??[],r=R.get(id)??[],k=K.get(id)??[],lp=placeOf(l),rp=placeOf(r);
      if(!lp){
        const deletedAt=state.deleted[id]??(k.length?deletedHere.get(id):undefined);
        // Written in Zo since: that wins over the delete, and the draft comes back.
        const writtenThere=r.some(rel=>{const f=remote.get(rel)!,known=state.files[rel];return state.deleted![id]?f.updatedAt>state.deleted![id]:!known||known.id!==f.id||known.revision!==f.revision;});
        if(deletedAt&&!writtenThere){if(r.length||k.length)await this.deleteRemote(state,id,[...new Set([...r,...k])],remote);continue;}
        if(!r.length){for(const rel of k)delete state.files[rel];continue;}
        if(!r.some(rel=>rel.endsWith('/draft.json')))continue;
        await this.pull(state,id,rp!,null,local,remote,r);delete state.deleted[id];touched=true;continue;
      }
      if(!r.length){
        // New on this Mac: saved to Zo below.
        if(!k.length)continue;
        if(!await this.goneFromZo(state,k.filter(rel=>rel.endsWith('/draft.json'))))continue;
        let written=false;for(const rel of l)if(await this.changedHere(state,local.get(rel))){written=true;break;}
        // Written in here since it was deleted in Zo: that wins, and it is saved to Zo again.
        if(written){for(const rel of k)delete state.files[rel];continue;}
        goneThere.push(id);continue;
      }
      let place=lp;
      if(lp!==rp){
        // Archived or restored on one side: the other follows.
        if(placeOf(k)===lp){
          await this.store.moveExternal(id,rp!);
          for(const rel of k){const p=parseRel(rel)!;state.files[relOf(id,rp!,p.name)]=state.files[rel];delete state.files[rel];}
          await this.save();this.again=true;touched=true;continue;
        }
        await this.moveRemote(state,id,rp!,lp,remote);place=lp;
      }
      const rels=[...remote.keys()].filter(rel=>parseRel(rel)?.id===id);
      const changedThere=rels.some(rel=>state.files[rel]?.revision!==remote.get(rel)!.revision);
      let removedThere=false;
      const missing=Object.keys(state.files).filter(rel=>parseRel(rel)?.id===id&&!remote.has(rel)&&local.has(rel));
      if(missing.length&&await this.goneFromZo(state,missing))removedThere=true;
      if(!changedThere&&!removedThere)continue;
      await this.pull(state,id,place,await this.store.readAt(id,place),local,remote,rels);touched=true;
    }
    // A folder that empties all at once is more likely moved or lost than deliberately cleared, so
    // a large share of drafts disappearing from Zo waits for a person instead of being deleted here.
    const known=new Set([...K.keys()]).size;
    if(goneThere.length>2&&goneThere.length*3>known){this.notice=`${goneThere.length} drafts are missing from ${state.base} in Zo. Draft kept them on this Mac. If you deleted them in Zo on purpose, delete them here too.`;return touched;}
    for(const id of goneThere){await this.store.removeExternal(id);for(const rel of K.get(id)??[])delete state.files[rel];touched=true;}
    return touched;
  }

  // Take a draft from Zo, merged with this Mac's copy (mine) if there is one. Only what this Mac
  // changed and Zo did not is kept from here; what Zo changed comes in; writing changed on both
  // sides is kept twice, as a new version.
  private async pull(state:State,id:string,place:Place,mine:Draft|null,local:Map<string,LocalFile>,remote:Map<string,RemoteEntry>,rels:string[]){
    const at=(name:string)=>relOf(id,place,name),downloaded=new Map<string,{bytes:Buffer;revision:number;id:string}>();
    const fetchFile=async(rel:string)=>{const got=await this.download(remote.get(rel)!.id);downloaded.set(rel,got);return got.bytes;};
    const recordRel=at('draft.json');if(!remote.has(recordRel))return;
    const record=JSON.parse((await fetchFile(recordRel)).toString('utf8'));
    const texts:Record<string,string>={};
    for(const v of Array.isArray(record?.versions)?record.versions:[]){
      const rel=at(`versions/v${v?.number}.md`),entry=remote.get(rel);
      // Not in Zo: this Mac's copy stands in, and is saved there again.
      if(!entry){const here=local.get(rel);if(here)texts[v.id]=await readFile(here.path,'utf8');continue;}
      const known=state.files[rel],here=local.get(rel);
      texts[v.id]=known&&known.revision===entry.revision&&here&&!await this.changedHere(state,here)?await readFile(here.path,'utf8'):(await fetchFile(rel)).toString('utf8');
    }
    let theirs:Draft;
    try{theirs=parseDraft(record,texts);}catch(error){console.error(`Draft sync skipped ${id} from Zo:`,error);return;}
    const changedThere=(v:Version)=>{const rel=at(`versions/v${v.number}.md`),known=state.files[rel];return !known||known.revision!==remote.get(rel)?.revision;};
    const changedHere=(v:Version)=>{const known=state.files[at(`versions/v${v.number}.md`)];return !known||sha256(v.text)!==known.sha;};
    const merged=mine?mergeDrafts(
      {draft:mine,metaChanged:await this.changedHere(state,local.get(recordRel)),changed:changedHere},
      {draft:theirs,metaChanged:state.files[recordRel]?.revision!==remote.get(recordRel)!.revision,changed:changedThere},
      new Set(state.baseVersions?.[id]??[])):theirs;
    for(const rel of rels){const name=parseRel(rel)!.name;if(name.startsWith('media/')&&!local.has(rel))await this.store.writeMediaExternal(id,place,name.slice(6),await fetchFile(rel));}
    await this.store.writeExternal(merged,place);
    // A brief name written on another Mac comes here as it is; it's only a name, so Zo's copy wins.
    const nameRel=at('name.json');if(remote.has(nameRel)&&state.files[nameRel]?.revision!==remote.get(nameRel)!.revision)await this.store.writeName(id,place,await fetchFile(nameRel));
    // Zo's copy is now the known one: anything the merge kept from this Mac differs from it and is
    // saved back to Zo by the push that follows.
    for(const [rel,got] of downloaded)state.files[rel]={id:got.id,revision:got.revision,sha:sha256(got.bytes),md5:createHash('md5').update(got.bytes).digest('hex'),size:-1,mtime:-1};
    await this.save();
  }
  private async download(fileId:string):Promise<{bytes:Buffer;revision:number;id:string}>{
    const read=await this.invoke<{file:RemoteFile;content:{format:'text';text:string}|{format:'bytes';bytes_base64:string}|{format:'url';url:string}}>('zo.file.read',{file_id:fileId});
    const {content,file}=read;
    if(content.format==='text')return {...file,bytes:Buffer.from(content.text,'utf8')};
    if(content.format==='bytes')return {...file,bytes:Buffer.from(content.bytes_base64,'base64')};
    if(content.format!=='url'||!content.url)throw Error('Zo returned an unreadable file.');
    for(let attempt=0;;attempt++){
      let response:Response|undefined;try{response=await this.fetch(content.url,{signal:AbortSignal.timeout(120_000)});}catch{}
      if(response?.ok)return {bytes:Buffer.from(await response.arrayBuffer()),revision:read.file.revision,id:read.file.id};
      if(attempt>=3)throw new ZoError('download_failed','The download from Zo didn’t finish.',true);
      await this.sleep(1000*2**attempt);
    }
  }
  // Deleted on this Mac: into Zo's trash, then cleared, with its folders removed once Zo lets them go.
  private async deleteRemote(state:State,id:string,rels:string[],remote:Map<string,RemoteEntry>){
    // Only trash files actually seen in the inventory. Keep the manifest live until last.
    const files=rels.flatMap(rel=>{const file=remote.get(rel);return file?[{rel,id:file.id,revision:file.revision}]:[];});
    files.sort((a,b)=>Number(a.rel.endsWith('/draft.json'))-Number(b.rel.endsWith('/draft.json')));
    const deletion:PackageDeletion={phase:'trash',files,attempted:0};
    state.deletion=deletion;
    for(const file of deletion.files){
      // Record the attempted revision before the call, including the lost-response case.
      deletion.attempted++;await this.save();
      const result=await this.invoke<RemoteFile>('zo.file.delete',{file_id:file.id,expected_revision:file.revision});
      if(result.id!==file.id||result.revision!==file.revision+1)throw new ZoError('conflict','Zo returned a different deleted revision.');
      file.trashedRevision=result.revision;
    }
    const packages=new Set(rels.flatMap(rel=>{
      const p=parseRel(rel)!,at=`${state.base}/${p.place==='archived'?'Archive/':''}`;
      return [dirname(this.remotePath(state,relOf(id,p.place,'draft.json'))),...[...this.remoteFolders.get(`${p.place}:${id}`)??[]].map(name=>at+name)];
    }));
    state.cleanup=[...new Set([...state.cleanup??[],...[...packages].flatMap(p=>[`${p}/versions`,`${p}/media`,p])])];
    for(const rel of rels)delete state.files[rel];
    delete state.names?.[id];state.deleted![id]=Date.now();
    deletion.phase='purge';await this.markIndex(state,id,'deleted');
    await this.finishDeletion(state);
  }
  private async finishDeletion(state:State){
    const deletion=state.deletion!;
    for(const file of deletion.files.slice(0,deletion.attempted)){
      try{
        if(deletion.phase==='purge'){
          await this.invoke('zo.file.purge',{file_id:file.id,expected_revision:file.trashedRevision});
        }else{
          // An interrupted package delete never commits. Put its exact trashed revisions
          // back before the next inventory, so the normal merge sees the complete draft.
          // Metadata by ID returns resource_not_found for trash. A live file (including
          // the one whose concurrent edit refused the delete) needs no restoration.
          try{await this.invoke('zo.file.get_metadata',{file_id:file.id});continue;}
          catch(error){if(!(error instanceof ZoError&&error.code==='resource_not_found'))throw error;}
          const revision=file.trashedRevision??file.revision+1;
          const restored=await this.invoke<RemoteFile>('zo.file.restore',{file_id:file.id,expected_revision:revision,idempotency_key:`draft-restore-${file.id}-${revision}`});
          const known=state.files[file.rel];
          if(known?.id===file.id&&known.revision===file.revision)known.revision=restored.revision;
        }
      }catch(error){
        if(error instanceof ZoError&&error.code==='resource_not_found')continue;
        // A restored, changed or leased file is no longer a candidate for this purge.
        if(deletion.phase==='purge'&&error instanceof ZoError&&error.code==='conflict')continue;
        throw error;
      }
    }
    delete state.deletion;await this.save();
  }
  private async cleanup(state:State){
    const left:string[]=[];
    for(const path of state.cleanup??[]){
      if(left.length>=50){left.push(path);continue;}
      try{await this.invoke('zo.folder.delete',{path});}catch(error){if(!(error instanceof ZoError&&error.code==='resource_not_found'))left.push(path);}
    }
    if(left.length!==(state.cleanup??[]).length){state.cleanup=left;await this.save();}
  }
  // Archived or restored here: the draft's folder in Zo moves to match, keeping each file's history.
  private async moveRemote(state:State,id:string,from:Place,to:Place,remote:Map<string,RemoteEntry>){
    await this.markIndex(state,id,to);
    const destination=await this.folderId(to==='archived'?`${state.base}/Archive`:state.base!,true);
    try{await this.invoke('zo.folder.update',{path:dirname(this.remotePath(state,relOf(id,from,'draft.json'))),destination_folder_id:destination});}
    catch(error){if(!(error instanceof ZoError&&['conflict','resource_not_found'].includes(error.code)))throw error;}
    const rekey=(rel:string)=>{const p=parseRel(rel);return p&&p.id===id&&p.place===from?relOf(id,to,p.name):null;};
    for(const rel of Object.keys(state.files)){const next=rekey(rel);if(next){state.files[next]=state.files[rel];delete state.files[rel];}}
    for(const [rel,entry] of [...remote]){const next=rekey(rel);if(next){remote.set(next,entry);remote.delete(rel);}}
    await this.save();
  }
  private async folderId(path:string,create:boolean):Promise<string|null>{
    for(let attempt=0;attempt<2;attempt++){
      try{const listed=await this.invoke<{folder?:{id:string}}>('zo.kb.list',{path});if(listed.folder?.id)return listed.folder.id;}
      catch(error){if(!(error instanceof ZoError&&error.code==='resource_not_found'))throw error;}
      if(!create)return null;
      const parent=path.split('/').slice(0,-1).join('/'),name=path.split('/').pop()!;
      try{await this.invoke('zo.folder.create',{parent_path:parent,name,create_parent_folders:true,idempotency_key:`draft-folder-${sha256(`${this.state?.workspaceId}:${path}`).slice(0,40)}`});}
      catch(error){if(!(error instanceof ZoError&&error.code==='conflict'))throw error;}
    }
    throw new ZoError('resource_not_found',`Zo couldn’t make ${path}.`);
  }

  // Everything changed on this Mac goes up, and versions removed from a draft here are removed there.
  private async push(state:State,files:LocalFile[],titles:Titles){
    // A draft not yet in Zo gets a folder named for it. One already there keeps its folder until retitle.
    const names=state.names??={},tracked=new Set(Object.keys(state.files).map(rel=>parseRel(rel)?.id));
    for(const [id,t] of titles)if(!names[id]&&!tracked.has(id))names[id]=folderName(t.brief?.name??t.title,id);
    const changed:{file:LocalFile;bytes:Buffer;sha:string}[]=[];
    for(const file of files){
      const known=state.files[file.rel];
      if(known&&known.size===file.size&&known.mtime===file.mtime)continue;
      let bytes:Buffer;try{bytes=await readFile(file.path);}catch{continue;}
      const sha=sha256(bytes);
      if(known?.sha===sha){state.files[file.rel]={...known,size:file.size,mtime:file.mtime};continue;}
      changed.push({file,bytes,sha});
    }
    const here=new Set(files.map(f=>f.rel)),packages=new Set(files.map(f=>{const p=parseRel(f.rel)!;return `${p.place}:${p.id}`;}));
    const removed=Object.keys(state.files).filter(rel=>{const p=parseRel(rel);return p&&!here.has(rel)&&packages.has(`${p.place}:${p.id}`);});
    this.pending=changed.length+removed.length;
    // Check removed versions while their metadata is still in the remote manifest.
    // If a writer won the race, the next pull can recover the version with its identity.
    for(const rel of removed){
      if(this.state!==state)return;
      const draft=parseRel(rel)!;await this.markIndex(state,draft.id,draft.place);
      const known=state.files[rel];
      try{await this.invoke('zo.file.delete',{file_id:known.id,expected_revision:known.revision});}
      catch(error){
        if(error instanceof ZoError&&error.code==='conflict'){
          // A lost delete response can be retried after Zo has advanced the revision.
          try{await this.invoke('zo.file.get_metadata',{file_id:known.id});throw error;}
          catch(check){if(!(check instanceof ZoError&&check.code==='resource_not_found'))throw check;}
        }else if(!(error instanceof ZoError&&error.code==='resource_not_found'))throw error;
      }
      delete state.files[rel];this.pending--;await this.save();
    }
    for(const item of changed){
      if(this.state!==state)return;
      const draft=parseRel(item.file.rel);if(draft)await this.markIndex(state,draft.id,draft.place);
      const remote=await this.upload(state,item.file.rel,item.bytes,item.sha);
      state.files[item.file.rel]={...remote,sha:item.sha,md5:createHash('md5').update(item.bytes).digest('hex'),size:item.file.size,mtime:item.file.mtime};
      this.pending--;await this.save();
    }
  }
  private async markIndex(state:State,id:string,place:IndexChange['place']){
    state.pendingIndex??={};
    state.pendingIndex[id]={change:crypto.randomUUID(),place};
    // Persist before touching cloud files. A crash or failed index write is announced
    // on the next successful pass, even when the file upload already completed.
    await this.save();
  }
  private async checkIndex(state:State):Promise<IndexHead|null>{
    try{
      const response=await this.request<IndexHead>('zo.file.get_metadata',{path:`${state.base}/${SYNC_INDEX}`},1,undefined,{etag:this.indexResponse?.etag});
      if(response.notModified){if(!this.indexResponse)throw Error('Missing cached sync index.');return this.indexResponse;}
      const head=response.result!;
      if(typeof head.id!=='string'||!Number.isSafeInteger(head.revision)||head.revision<1)throw Error('MyCloud returned an invalid sync index revision.');
      this.indexResponse={id:head.id,revision:head.revision,etag:response.etag};return this.indexResponse;
    }catch(error){if(error instanceof ZoError&&error.code==='resource_not_found'){this.indexResponse=undefined;return null;}throw error;}
  }
  private async publishIndex(state:State,observed:IndexHead|null){
    const pending={...state.pendingIndex};
    let existing=observed!==null;
    for(let attempt=0;attempt<5;attempt++){
      let file:IndexHead|undefined,changes:SyncIndex['changes']={};
      if(existing){
        try{
          const read=await this.invoke<{file:IndexHead;content:{format:string;text?:string}}>('zo.file.read',{path:`${state.base}/${SYNC_INDEX}`,format:'text'});
          if(read.content.format!=='text'||!read.content.text||read.content.text.length>100_000)throw Error('Draft’s cloud sync index is invalid. Your writing is safe on this Mac.');
          const index=JSON.parse(read.content.text) as SyncIndex;
          if(index.schemaVersion!==1||typeof index.generation!=='string'||!index.changes||Array.isArray(index.changes)||typeof index.changes!=='object')throw Error('Draft’s cloud sync index could not be read. Your writing is safe on this Mac.');
          for(const [id,change] of Object.entries(index.changes))if(/^[A-Za-z0-9][A-Za-z0-9._-]{0,150}$/.test(id)&&change&&typeof change.change==='string'&&['live','archived','deleted'].includes(change.place))changes[id]=change;
          file=read.file;
        }catch(error){if(error instanceof ZoError&&error.code==='resource_not_found')existing=false;else throw error;}
      }
      // Bounded recent changes plus a new generation invalidate every older checkpoint.
      // Full inventories, not retained tombstones, recover clients offline for longer.
      for(const id of Object.keys(pending))delete changes[id];
      const index:SyncIndex={schemaVersion:1,generation:crypto.randomUUID(),changes:Object.fromEntries(Object.entries({...changes,...pending}).slice(-128))};
      const content=JSON.stringify(index),key=`draft-index-${sha256(`${state.workspaceId}:${state.base}:${content}:${file?.revision??0}`)}`;
      try{
        const head=file?await this.invoke<IndexHead>('zo.file.update',{file_id:file.id,content,expected_revision:file.revision,idempotency_key:key}):await this.invoke<IndexHead>('zo.file.create',{parent_path:state.base,create_parent_folders:true,name:SYNC_INDEX,content,idempotency_key:key});
        for(const [id,change] of Object.entries(pending))if(state.pendingIndex?.[id]?.change===change.change)delete state.pendingIndex[id];
        const caughtUp=file?file.id===observed?.id&&file.revision===observed.revision:observed===null;
        return {head,caughtUp};
      }catch(error){if(!(error instanceof ZoError&&error.code==='conflict'))throw error;existing=true;}
    }
    throw new ZoError('conflict','Another Mac is updating Draft’s sync index. Draft will check again.');
  }
  // Brief names are written in the background, one draft at a time, so a slow model never holds up
  // sync. A draft is named once its writing has settled, and the name goes to Zo with the next sync.
  private startNaming(state:State){
    if(!this.name||this.naming||this.state!==state||this.stopped||this.paused)return;
    this.naming=this.nameDrafts(state).catch(error=>console.error('Draft sync naming:',error)).finally(()=>{this.naming=undefined;});
  }
  private async nameDrafts(state:State){
    for(;;){
      if(this.state!==state||this.stopped||this.paused)return;
      const next=await this.unnamed(state);if(!next)return;
      this.named.set(next.id,next.sha);
      let name:string|null=null;try{name=await this.name!(next.text);}catch{}
      const clean=(name??'').replace(/[\u0000-\u001f]+/g,' ').replace(/^["'“‘\s]+|["'”’\s.]+$/g,'').replace(/\s+/g,' ');
      if(!clean)continue;
      await this.store.writeName(next.id,next.place,Buffer.from(JSON.stringify({name:[...clean].slice(0,NAME_LENGTH).join('').trim(),words:next.words,at:new Date(this.now()).toISOString()},null,2)+'\n'));
      this.changed();
    }
  }
  // A draft due a brief name: settled, with enough writing, and unnamed or much changed since.
  private async unnamed(state:State){
    for(const [id,t] of await this.titles(this.worthSaving(state,await this.localFiles()))){
      if(this.now()-t.mtime<RETITLE_MS)continue;
      const text=await this.latestText(id,t.place);if(!text)continue;
      const words=text.split(/\s+/).filter(Boolean).length,sha=sha256(text);
      if(words<NAME_WORDS||(t.brief&&!renameDue(t.brief.words,words))||this.named.get(id)===sha)continue;
      return {id,place:t.place,text,words,sha};
    }
    return null;
  }
  // The newest version with writing in it; a fresh, empty version doesn't describe the draft.
  private async latestText(id:string,place:Place):Promise<string|null>{
    try{
      const root=this.store.package(id,place==='archived'),record=await readJSON<{versions?:{number?:unknown}[]}>(join(root,'draft.json'));
      for(const n of (record.versions??[]).map(v=>Number(v.number)).filter(Number.isInteger).sort((a,b)=>b-a)){
        try{const text=(await readFile(join(root,'versions',`v${n}.md`),'utf8')).slice(0,20000);if(text.trim())return text;}catch{}
      }
    }catch{}
    return null;
  }
  // For tests: wait for sync and brief names to finish.
  async idle(){while(this.running||this.naming){await this.running;await this.naming;}}
  // Each draft's title, brief name and place, from this Mac's files.
  private async titles(files:LocalFile[]):Promise<Titles>{
    const titles:Titles=new Map();
    for(const file of files.filter(f=>f.rel.endsWith('/draft.json'))){
      const p=parseRel(file.rel)!;let title='';try{title=String((await readJSON<{title?:unknown}>(file.path)).title??'').trim();}catch{}
      let brief:{name:string;words:number}|undefined;
      try{const value=await readJSON<{name?:unknown;words?:unknown}>(join(dirname(file.path),'name.json'));if(typeof value.name==='string'&&value.name.trim()&&Number.isInteger(value.words))brief={name:value.name.trim(),words:value.words as number};}catch{}
      titles.set(p.id,{title,place:p.place,mtime:file.mtime,...brief?{brief}:{}});
    }
    return titles;
  }
  // A draft whose folder should take its settled title.
  private renameFor(state:State,id:string,{title,mtime,brief}:{title:string;mtime:number;brief?:{name:string}}){
    const have=state.names?.[id],want=folderName(brief?.name??title,id);
    return have&&have!==want&&this.now()-mtime>=RETITLE_MS&&!this.refused.has(`${id}:${want}`)?{have,want}:null;
  }
  private retitleDue(state:State,titles:Titles){for(const [id,t] of titles)if(this.renameFor(state,id,t))return true;return false;}
  // A folder whose draft was retitled is renamed to match, keeping its files and their history.
  // Another Mac that renamed it first, or a name already taken, leaves it for a later check.
  private async retitle(state:State,titles:Titles){
    let renamed=false;
    for(const [id,t] of titles){
      const rename=this.renameFor(state,id,t);
      if(!rename||!this.remoteFolders.get(`${t.place}:${id}`)?.has(rename.have))continue;
      await this.markIndex(state,id,t.place);
      try{await this.invoke('zo.folder.update',{path:dirname(this.remotePath(state,relOf(id,t.place,'draft.json'))),name:rename.want});}
      catch(error){if(error instanceof ZoError&&['conflict','resource_not_found'].includes(error.code)){this.refused.add(`${id}:${rename.want}`);continue;}throw error;}
      state.names![id]=rename.want;this.remoteFolders.set(`${t.place}:${id}`,new Set([rename.want]));renamed=true;await this.save();
    }
    if(renamed)this.folderCache.clear();
  }
  // A draft with files in more than one folder, as when a Mac still on an earlier version adds a
  // version under the old name, has them moved into its own folder, keeping their IDs and history.
  // The emptied folders are removed.
  private async gather(state:State,titles:Titles){
    let moved=false;
    for(const [key,strays] of this.strays){
      const place=key.slice(0,key.indexOf(':')) as Place,id=key.slice(key.indexOf(':')+1);
      if(titles.get(id)?.place!==place)continue;
      const home=dirname(this.remotePath(state,relOf(id,place,'draft.json')));
      if(!await this.folderId(home,false))continue;
      let here=false;
      for(const [folder,stray] of strays){
        if(stray.blocked)continue;
        let left=false;
        for(const file of stray.moves){
          const sub=dirname(file.name),destination=await this.folderId(sub==='.'?home:`${home}/${sub}`,true);
          try{await this.invoke('zo.file.update',{file_id:file.fileId,destination_folder_id:destination});moved=here=true;}
          catch(error){if(error instanceof ZoError&&['conflict','resource_not_found'].includes(error.code)){left=true;continue;}throw error;}
        }
        if(left)continue;
        const path=`${state.base}/${place==='archived'?'Archive/':''}${folder}`;
        state.cleanup=[...new Set([...state.cleanup??[],`${path}/versions`,`${path}/media`,path])];
        this.remoteFolders.get(key)?.delete(folder);await this.save();
      }
      if(here)await this.markIndex(state,id,place);
    }
    this.strays=new Map();
    if(moved)this.folderCache.clear();
  }
  // A readable list at the top of the folder, so a person or agent in Zo can find a draft by title.
  private async publishList(state:State,titles:Titles){
    const rows:string[]=[];
    for(const [id,t] of titles)if(t.place==='live')rows.push(`- ${(t.title||'Untitled').replace(/[\r\n]+/g,' ')} — \`${state.names?.[id]??folderName(t.brief?.name??t.title,id)}\``);
    rows.sort((a,b)=>a.localeCompare(b));
    const list=Buffer.from(`# Drafts\n\nDraft keeps your drafts here and on each Mac you connect. Each folder is one draft, with a brief name for what it’s about: \`draft.json\`, and every version as Markdown in \`versions/\`. Archived drafts are in \`Archive/\`.\n\n${rows.join('\n')}\n`),sha=sha256(list);
    if(state.files['Drafts.md']?.sha===sha)return;
    const remote=await this.upload(state,'Drafts.md',list,sha);
    state.files['Drafts.md']={...remote,sha,md5:createHash('md5').update(list).digest('hex'),size:list.length,mtime:0};await this.save();
  }
  private async upload(state:State,rel:string,bytes:Buffer,sha:string):Promise<RemoteFile>{
    const path=this.remotePath(state,rel),known=state.files[rel],key=(step:string,revision=0)=>`draft-${step}-${sha256(`${state.workspaceId}:${path}:${sha}:${revision}`).slice(0,48)}`;
    // Leave space for the bounded action envelope, path, and key after JSON escaping.
    let text=!rel.includes('/media/')&&bytes.length<=INLINE_WRITE_BYTES?bytes.toString('utf8'):null;
    if(text!==null&&Buffer.byteLength(JSON.stringify(text))>REQUEST_BYTES-16*1024)text=null;
    const replace=async(file:RemoteFile):Promise<RemoteFile>=>{
      try{return await this.replace(file,bytes,text,key('update',file.revision));}
      catch(error){
        // Leave both copies intact. The next pass rereads and merges concurrent writing.
        if(error instanceof ZoError&&error.code==='conflict')this.again=false;
        throw error;
      }
    };
    if(known){
      try{return await replace(known);}
      catch(error){
        // This readable summary is derived from the reconciled library, not writing.
        // Another Mac can regenerate it too; refresh its revision before replacing it.
        if(rel==='Drafts.md'&&error instanceof ZoError&&error.code==='conflict')return replace(await this.invoke<RemoteFile>('zo.file.get_metadata',{path}));
        if(!(error instanceof ZoError&&error.code==='resource_not_found'))throw error;
      }
    }
    for(let attempt=0;;attempt++){
      try{return await this.create(dirname(path),basename(path),bytes,text,key('create'));}
      catch(error){
        if(!(error instanceof ZoError&&error.code==='conflict'))throw error;
        try{
          const found=await this.invoke<RemoteFile>('zo.file.get_metadata',{path});
          // A file appeared after the inventory. Reconcile it before writing over its text.
          if(parseRel(rel))throw error;
          return await replace(found);
        }
        catch(missing){
          // Not there after all: making its folders raced with something else in Zo. The same request is safe to repeat.
          if(!(missing instanceof ZoError&&missing.code==='resource_not_found')||attempt>=2)throw missing;
          await this.sleep(1000*(attempt+1));
        }
      }
    }
  }
  private async create(parent:string,name:string,bytes:Buffer,text:string|null,key:string):Promise<RemoteFile>{
    if(text!==null)return this.invoke<RemoteFile>('zo.file.create',{parent_path:parent,create_parent_folders:true,name,content:text,idempotency_key:key});
    const upload_id=await this.uploadBytes('zo.file.prepare_create',{parent_path:parent,create_parent_folders:true,name,byte_length:bytes.length,idempotency_key:`${key}-prepare`},bytes);
    return this.invoke<RemoteFile>('zo.file.create',{upload_id,idempotency_key:key});
  }
  private async replace(file:RemoteFile,bytes:Buffer,text:string|null,key:string):Promise<RemoteFile>{
    if(text!==null)return this.invoke<RemoteFile>('zo.file.update',{file_id:file.id,content:text,expected_revision:file.revision,idempotency_key:key});
    const upload_id=await this.uploadBytes('zo.file.prepare_update',{file_id:file.id,byte_length:bytes.length,expected_revision:file.revision,idempotency_key:`${key}-prepare`},bytes);
    return this.invoke<RemoteFile>('zo.file.update',{file_id:file.id,upload_id,expected_revision:file.revision,idempotency_key:key});
  }
  private async uploadBytes(action:'zo.file.prepare_create'|'zo.file.prepare_update',input:Record<string,unknown>,bytes:Buffer):Promise<string>{
    const checksum='md5='+createHash('md5').update(bytes).digest('base64');
    for(let attempt=0;;attempt++){
      // The same prepare key recovers bytes already received or issues a fresh session URL.
      const prepared=await this.invoke<{upload_id:string;upload_url:string|null;upload_headers?:Record<string,string>}>(action,input);
      if(prepared.upload_url===null)return prepared.upload_id;
      let response:Response|undefined;
      try{
        response=await this.fetch(prepared.upload_url,{method:'PUT',headers:{'Content-Type':'application/octet-stream',...prepared.upload_headers,'X-Goog-Hash':checksum},body:new Uint8Array(bytes),signal:AbortSignal.timeout(120_000)});
      }catch{}
      if(response?.ok)return prepared.upload_id;
      const retryable=!response||[404,408,410,429].includes(response.status)||response.status>=500;
      if(!retryable||attempt>=3)throw new ZoError('upload_failed','The upload to Zo didn’t finish.',retryable);
      await this.sleep(1000*2**attempt);
    }
  }

  // System API call as the service account. Transient failures retry with the same idempotency
  // key, so a write that may already have happened is never done twice.
  async invoke<T>(action:string,input:Record<string,unknown>,version=1,query?:Record<string,unknown>):Promise<T>{
    return (await this.request<T>(action,input,version,query)).result!;
  }
  private async request<T>(action:string,input:Record<string,unknown>,version:number,query?:Record<string,unknown>,read?:{etag?:string}):Promise<{result?:T;etag?:string;notModified?:boolean}>{
    let renewed=false;
    for(let attempt=0;;attempt++){
      const token=await this.token();
      let response:Response|undefined;
      const url=read?`${this.config.apiOrigin}/zo-system-api/v1/invoke/${encodeURIComponent(this.state!.workspaceId)}/v${version}/${action}?${new URLSearchParams({input:JSON.stringify(input)})}`:`${this.config.apiOrigin}/zo-system-api/v1/invoke`;
      try{response=await this.fetch(url,{method:read?'GET':'POST',headers:{Authorization:`Bearer ${token}`,...(read?(read.etag?{'If-None-Match':read.etag}:{}):{'Content-Type':'application/json',...(this.state?.auth==='oauth'?{'Zo-Workspace-Id':this.state.workspaceId}:{})})},...(read?{}:{body:JSON.stringify({action,input,options:query?{version,query}:{version}})}),signal:AbortSignal.timeout(90_000)});}catch{}
      if(response?.status===401&&!renewed){renewed=true;this.access=undefined;this.auth.invalidate();attempt--;continue;}
      if(read&&response?.status===304)return {notModified:true};
      const body=response?await response.json().catch(()=>null) as any:null;
      if(response?.ok&&body&&'result' in body)return {result:body.result as T,etag:response.headers.get('etag')??undefined};
      const code=String(body?.error?.code??(response?`http_${response.status}`:'network')),transient=!response||response.status>=500||response.status===429||TRANSIENT.has(code);
      if(response?.status===401)throw new NeedsCredentials();
      if(!transient||attempt>=4)throw new ZoError(code,String(body?.error?.message??'Zo didn’t accept the request.'),transient,code==='permission_denied'?grantHint(action,body?.error?.details):undefined);
      const after=Number(body?.error?.details?.retry_after_seconds??response?.headers.get('retry-after'));
      await this.sleep(Number.isFinite(after)&&after>0?Math.min(after,60)*1000:1000*2**attempt);
    }
  }
  // Tokens last five minutes. A service account has no refresh token: it exchanges its secret again.
  private async token():Promise<string>{
    if(this.state?.auth==='oauth')return this.auth.token();
    if(this.access&&this.access.expires>Date.now()+30_000)return this.access.token;
    const state=this.state;if(!state)throw new NeedsCredentials();
    this.exchanging??=(async()=>{
      const secret=await this.secrets.get(this.account);if(!secret)throw new NeedsCredentials();
      const result=await this.exchange(state.clientId,secret);
      if(result==='rejected')throw new NeedsCredentials();
      this.access=result;return result.token;
    })().finally(()=>{this.exchanging=undefined;});
    return this.exchanging;
  }
  private async identifyLegacySignIn(){
    const state=this.state;
    if(state?.auth!=='oauth'||state.subject||state.selecting)return;
    const workspace=(await this.auth.workspaces()).find(w=>w.workspace_id===state.workspaceId);
    if(!workspace)throw new SignInNeeded('Reconnect to your Zo workspace.');
    state.subject=workspace.subject;await this.save();
  }
  async signIn(open:(url:string)=>Promise<void>=openExternalLink):Promise<SyncStatus>{
    await this.pause();this.phase='signing-in';this.message=undefined;
    try{
      if(this.state){
        // Older installations did not record the identity or folder ID. Capture them
        // while the old credential still works, otherwise start fresh on selection.
        await this.identifyLegacySignIn().catch(()=>{});
        if(!this.state.selecting&&this.state.base&&!this.state.baseId)
          this.state.baseId=await this.folderId(this.state.base,false).catch(()=>null)??undefined;
        this.state.selecting='workspace';await this.save();
      }
      if(this.auth.enabled||this.auth.legacy)await this.auth.disconnect();
      const url=await this.auth.begin(async error=>{
        if(error){this.phase='needs-credentials';this.message=error.message;return;}
        this.access=undefined;
        await this.secrets.delete(this.account);
        this.phase='choose-workspace';this.message=undefined;
      });
      await open(url);return this.status();
    }catch(error){this.auth.cancel();this.phase='needs-credentials';this.message=error instanceof Error?error.message:'Could not open Zo.';throw error;}
  }
  async workspaces():Promise<Workspace[]>{return this.auth.workspaces();}
  async chooseWorkspace(id:unknown):Promise<SyncStatus>{
    const workspace=(await this.auth.workspaces()).find(w=>w.workspace_id===id);
    if(!workspace)throw Error('Choose a workspace you approved in Zo.');
    await this.pause();
    this.folderCache.clear();
    const previous=this.state;
    const same=previous?.auth==='oauth'&&previous.workspaceId===workspace.workspace_id&&previous.subject?.type===workspace.subject.type&&previous.subject.id===workspace.subject.id;
    this.state={schemaVersion:3,files:{},...(same?previous:{}),auth:'oauth',clientId:ZO_CLIENT_ID,workspaceId:workspace.workspace_id,workspaceName:workspace.name,subject:workspace.subject,selecting:'folder',connectedAt:new Date().toISOString()};
    this.phase='choose-folder';this.message=undefined;await this.save();return this.status();
  }
  private async pause(){
    this.paused=true;
    clearTimeout(this.timer);this.timer=undefined;clearTimeout(this.sweep);this.sweep=undefined;
    this.again=false;await this.running;
    clearTimeout(this.timer);this.timer=undefined;clearTimeout(this.sweep);this.sweep=undefined;this.indexResponse=undefined;
  }
  // Stop background work when an embedding host closes, retaining its connection.
  async close(){await this.pause();this.auth.cancel();}
  private async exchange(clientId:string,clientSecret:string):Promise<{token:string;expires:number}|'rejected'>{
    for(let attempt=0;;attempt++){
      let response:Response|undefined;
      try{response=await this.fetch(`${this.config.authOrigin}/zo-system-api/oauth/token`,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'client_credentials',client_id:clientId,client_secret:clientSecret,resource:this.resource}),signal:AbortSignal.timeout(30_000)});}catch{}
      const body=response?await response.json().catch(()=>null) as any:null;
      if(response?.ok&&typeof body?.access_token==='string')return {token:body.access_token,expires:Date.now()+Number(body.expires_in??300)*1000};
      if(response&&[400,401].includes(response.status))return 'rejected';
      if(attempt>=3)throw new ZoError('temporarily_unavailable','Zo is unavailable right now.',true);
      await this.sleep(1000*2**attempt);
    }
  }

  // Connect with the service account's credential, checked with Zo before anything is saved.
  // Choosing the folder is a separate step, unless one is given here.
  async connect(input:{credentials?:unknown;folder?:unknown}):Promise<SyncStatus>{
    const parsed=parseCredentials(String(input.credentials??'')),{clientId,clientSecret}=parsed;
    const folder=input.folder??parsed.folder,chosen=folder===undefined?undefined:normalizeFolder(folder);
    let access:{token:string;expires:number}|'rejected';
    try{access=await this.exchange(clientId,clientSecret);}catch{throw Error('Draft couldn’t reach Zo. Try again in a moment.');}
    if(access==='rejected')throw Error('Zo didn’t accept this credential. Check that you copied the whole file, or create a new credential.');
    const workspaceId=workspaceOf(access.token);
    const workspace=(await this.auth.workspaces(access.token).catch(()=>[])).find(w=>w.workspace_id===workspaceId);
    await this.pause();this.auth.cancel();this.folderCache.clear();
    await this.secrets.set(this.account,clientSecret);
    // A new credential for the same workspace keeps its folder and what is already saved there.
    const previous=this.state?.workspaceId===workspaceId?this.state:null,base=chosen??previous?.base;
    clearTimeout(this.timer);this.timer=undefined;
    const sameIdentity=workspace&&previous?.subject?workspace.subject.type===previous.subject.type&&workspace.subject.id===previous.subject.id:previous&&!previous.auth&&previous.clientId===clientId;
    const same=sameIdentity&&previous?.base===base?previous:null;
    this.state={schemaVersion:3,files:{},...same,auth:undefined,selecting:undefined,clientId,workspaceId,subject:workspace?.subject??same?.subject,workspaceName:parsed.workspaceName??workspace?.name??previous?.workspaceName,base,connectedAt:new Date().toISOString()};
    this.access=access;this.message=undefined;
    try{const workspace=await this.invoke<{display_name?:string}>('zo.workspace.get',{workspace_id:workspaceId});if(workspace.display_name)this.state.workspaceName=workspace.display_name;}catch{}
    await this.save();
    if(base){this.forceScan=true;this.start();}else this.phase='choose-folder';
    return this.status();
  }
  private start(){this.paused=false;this.phase='waiting';this.startSweep();this.firstChange=this.now();this.schedule(0);}

  // The folders this service account can see, for choosing where drafts go. With no path, its top-level folders.
  async folders(path?:unknown):Promise<FolderList>{
    if(!this.state)throw Error('Connect a Zo workspace first.');
    const at=path===undefined||path===null||path===''?null:normalizeFolder(path);
    const folders:{name:string;path:string}[]=[],seen=new Set<string>();let cursor:string|undefined;
    for(let page=0;page<500;page++){
      let result:{entries:{kind:string;path:string;folder?:{name:string}}[];next_cursor:string|null};
      try{result=await this.invoke('zo.kb.list',at?{path:at}:{},1,cursor?{cursor}:undefined);}
      catch(error){
        if(error instanceof ZoError&&error.grantHint)throw Error(error.grantHint);
        if(error instanceof ZoError&&['permission_denied','resource_not_found'].includes(error.code))throw Error(at?`This service account can’t see inside ${at}.`:'This service account can’t see your folders. Open a folder it can use.');
        throw error instanceof ZoError?Error('Draft couldn’t reach Zo. Try again in a moment.'):error;
      }
      for(const entry of result.entries){
        const name=entry.folder?.name??entry.path.split('/').pop()??'';
        // A draft's own package folder is not somewhere to save drafts.
        if(entry.kind==='folder'&&!name.endsWith('.draft'))folders.push({name,path:entry.path});
      }
      if(!result.next_cursor)break;
      if(page===499||seen.has(result.next_cursor))throw Error('Zo could not finish listing folders. Try again.');
      cursor=result.next_cursor;seen.add(cursor);
    }
    folders.sort((a,b)=>a.name.localeCompare(b.name,undefined,{sensitivity:'base'}));
    const parent=at&&at.split('/').length>2?at.split('/').slice(0,-1).join('/'):null;
    return {path:at,parent,folders};
  }
  async createFolder(parent:unknown,name:unknown):Promise<{name:string;path:string}>{
    if(!this.state)throw Error('Connect a Zo workspace first.');
    const at=normalizeFolder(parent),clean=typeof name==='string'?name.trim().normalize('NFC'):'';
    if(!clean||clean==='.'||clean==='..'||/[\/\u0000-\u001f]/.test(clean)||Buffer.byteLength(clean)>255)throw Error('Use a folder name without slashes.');
    try{await this.invoke('zo.folder.create',{parent_path:at,name:clean,idempotency_key:`draft-folder-${crypto.randomUUID()}`});}
    catch(error){
      if(error instanceof ZoError&&error.grantHint)throw Error(error.grantHint);
      if(error instanceof ZoError&&error.code==='conflict')throw Error(`There’s already something named ${clean} here.`);
      if(error instanceof ZoError&&['permission_denied','resource_not_found'].includes(error.code))throw Error('This service account can’t add folders here.');
      throw error instanceof ZoError?Error('Zo couldn’t make the folder. Try again in a moment.'):error;
    }
    return {name:clean,path:`${at}/${clean}`};
  }
  // Sync with this folder from now on. Drafts already in it come to this Mac, and this Mac's go to it;
  // the old folder keeps its copy.
  async chooseFolder(path:unknown):Promise<SyncStatus>{
    const state=this.state;if(!state)throw Error('Connect a Zo workspace first.');
    if(state.selecting==='workspace'||['needs-credentials','signing-in','choose-workspace'].includes(this.phase))throw Error('Choose an authorized Zo workspace first.');
    const base=normalizeFolder(path);
    const wasPaused=this.paused;
    await this.pause();
    let folderId:string|null;
    try{folderId=await this.folderId(base,false);}
    catch(error){
      if(!wasPaused)this.start();
      if(error instanceof ZoError&&error.grantHint)throw Error(error.grantHint);
      throw error;
    }
    this.folderCache.clear();
    if(state.base&&state.baseId&&state.baseId===folderId){
      const oldBase=state.base;
      if(base!==oldBase){
        state.cleanup=state.cleanup?.filter(path=>path.startsWith(oldBase+'/')).map(path=>base+path.slice(oldBase.length));
        state.base=base;
      }
    }else{
      this.state={schemaVersion:3,auth:state.auth,clientId:state.clientId,workspaceId:state.workspaceId,workspaceName:state.workspaceName,subject:state.subject,connectedAt:state.connectedAt,base,baseId:folderId??undefined,files:{}};
    }
    delete this.state!.selecting;await this.save();
    this.forceScan=true;this.message=undefined;this.start();
    return this.status();
  }
  // Forget the credential on this Mac. The drafts stay here, and everything already in Zo stays
  // there; deleting the service account in Zo revokes it everywhere.
  async disconnect(){
    await this.pause();
    await this.auth.disconnect();
    this.folderCache.clear();
    this.state=null;this.access=undefined;this.phase='off';this.message=undefined;
    await this.secrets.delete(this.account);
    await atomicWrite(this.statePath,JSON.stringify({schemaVersion:2,disconnected:true})+'\n');
    return this.status();
  }
  private async save(){if(this.state)await atomicWrite(this.statePath,JSON.stringify(this.state,null,2)+'\n');}
}
