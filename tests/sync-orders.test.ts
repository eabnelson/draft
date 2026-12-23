// Every order in which typing, sync, saves and their replies can interleave, up to a bounded
// length, against the real document store. The window below follows native/rune-prototype/src/sync.rs.
import {expect,test} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DraftStore} from '../desktop/documents';
import {addVersion,editVersion,fresh,type Draft} from '../src/model';

const steps=['type 1','type 2','sync 1','sync 2','save','reply','poll'] as const;
type Step=typeof steps[number];
type Saved={draft?:Draft;seq:number};

async function open(root:string){
  const store=new DraftStore(join(root,crypto.randomUUID()));
  let start=fresh();start=editVersion(start,start.versions[0].id,'one');start=addVersion(start).draft;
  const ids=start.versions.map(v=>v.id);start=editVersion(start,ids[1],'two');
  await store.load();await store.save(start);
  let draft=start,seen=0,revision=0,saved=0,sent:{revision:number;result:Saved}|null=null,count=0;
  const local:string[]=[],remote:string[]=[];
  const dirty=()=>revision!==saved;
  const text=(d:Draft,id:string)=>d.versions.find(v=>v.id===id)?.text;
  const run:Record<Step,()=>Promise<boolean>>={
    'type 1':()=>type(0),'type 2':()=>type(1),'sync 1':()=>pull(0),'sync 2':()=>pull(1),
    async save(){if(!dirty()||sent)return false;sent={revision,result:await store.save(draft,seen)};return true;},
    async reply(){
      if(!sent)return false;
      const {revision:at,result}=sent;sent=null;saved=Math.max(saved,at);
      if(at===revision&&result.draft)draft=result.draft;
      if(at===revision||!result.draft)seen=result.seq;
      return true;
    },
    async poll(){
      if(dirty()||sent)return false;
      const change=(await store.changesSince(seen)).changes.find(c=>c.id===draft.id);
      if(!change?.draft)return false;
      draft=change.draft;seen=change.seq;return true;
    },
  };
  async function type(i:number){
    if(text(draft,ids[i])===undefined)return false;
    const word=`local${++count}`;local.push(word);draft=editVersion(draft,ids[i],`${text(draft,ids[i])} ${word}`);revision++;return true;
  }
  async function pull(i:number){
    const disk=await store.read(store.package(start.id)),word=`remote${++count}`;remote.push(word);
    await store.writeExternal(editVersion(disk,ids[i],`${text(disk,ids[i])} ${word}`),'live');return true;
  }
  // Let everything in flight finish, then compare the window with the files.
  async function settle(){
    for(let i=0;i<8;i++)if(!await run.reply()&&!await run.save()&&!await run.poll())break;
    const disk=await store.read(store.package(start.id)),problems:string[]=[];
    const words=(d:Draft)=>new Set(d.versions.flatMap(v=>v.text.split(' ')));
    for(const [where,found] of [['files',words(disk)],['window',words(draft)]] as const)
      for(const word of [...local,...remote])if(!found.has(word))problems.push(`${word.replace(/\d/,'')} writing missing from the ${where}`);
    for(const copy of disk.versions.filter(v=>v.name?.includes('from Zo'))){
      const others=new Set(disk.versions.filter(v=>v!==copy).flatMap(v=>v.text.split(' ')));
      if(copy.text.split(' ').every(word=>others.has(word)))problems.push('a “from Zo” copy of writing that is already here');
    }
    return [...new Set(problems)];
  }
  return {run,settle};
}

test('no order of typing, syncing and saving loses writing or repeats it',async()=>{
  const root=await mkdtemp(join(tmpdir(),'draft-orders-'));
  const depth=Number(process.env.DRAFT_ORDERS??4),found=new Map<string,{count:number;shortest:string}>();let orders=0;
  // Grow only from orders where every step did something, so each one is distinct.
  let level:Step[][]=[[]];
  try{
    for(let length=1;length<=depth;length++){
      const next:Step[][]=[];
      const queue=level.flatMap(path=>steps.map(step=>[...path,step]));
      await Promise.all(Array.from({length:16},async()=>{
        for(let path=queue.pop();path;path=queue.pop()){
          const window=await open(root);let live=true;
          for(const step of path)if(!(live=await window.run[step]()))break;
          if(!live)continue;
          next.push(path);orders++;
          for(const problem of await window.settle()){const seen=found.get(problem);if(seen)seen.count++;else found.set(problem,{count:1,shortest:path.join(' → ')});}
        }
      }));
      level=next;
    }
  }finally{await rm(root,{recursive:true,force:true});}
  if(process.env.DRAFT_ORDERS)console.log(`${orders} orders up to ${depth} steps`,Object.fromEntries(found));
  expect(Object.fromEntries(found)).toEqual({});
},120_000);
