// Real host SQLite timings. Network/storage delays are controlled simulations,
// explicitly separate from native cold-launch/bridge/camera measurements.
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { SqliteCatalogStore } from '../src/features/products/catalog-store.ts';
import { readLocalSession } from '../src/utils/local-session.ts';
const temp = await mkdtemp(join(tmpdir(), 'paymi-local-first-'));
const path = join(temp, 'catalog.db');
const adapter = db => ({ execAsync: async sql => db.exec(sql), runAsync: async (sql, ...args) => db.prepare(sql).run(...args),
  getFirstAsync: async (sql, ...args) => db.prepare(sql).get(...args) ?? null, getAllAsync: async (sql, ...args) => db.prepare(sql).all(...args) });
const percentile = values => {
  values.sort((a,b) => a-b);
  return { samples: values.length, p50Ms: +values[Math.ceil(values.length*.5)-1].toFixed(3), p95Ms: +values[Math.ceil(values.length*.95)-1].toFixed(3) };
};
async function measure(fn, count) { const values=[]; for(let i=0;i<count;i++){ const start=performance.now(); await fn(i); values.push(performance.now()-start); } return percentile(values); }
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const reports = [];
let db;
try {
  db = new DatabaseSync(path);
  let store = new SqliteCatalogStore(adapter(db));
  await store.initialize();
  const total=10000, pageSize=100;
  const started=performance.now();
  const pages=[];
  for(let offset=0;offset<total;offset+=pageSize){
    const changes=Array.from({length:pageSize},(_,j)=>{
      const i=offset+j;
      return {productId:`p${i}`,version:String(i+1),deleted:false,product:{id:`p${i}`,title:`Product ${i} Green Tea`,
        barcode:`UNIT-${i}`,caseBarcode:`CASE-${i}`,img:`https://example.invalid/images/${i}.jpg`,category:'Tea',
        packagingConfigurations:[{id:`pack-${i}`,caseBarcode:`OUTER-${i}`,unitsPerCase:12,packageSize:'12 x 250g'}]
      }};
    });
    const start=performance.now();
    await store.apply('customer.shop',String(offset),{changes,nextCursor:String(offset+pageSize),hasMore:offset+pageSize<total,visibility:'all'});
    pages.push(performance.now()-start);
  }
  reports.push({name:'initial catalog import',products:total,elapsedMs:+(performance.now()-started).toFixed(2),page:percentile(pages)});
  reports.push({name:'cached barcode lookup',...(await measure(i=>store.byBarcode('customer.shop',`OUTER-${i%total}`),1000))});
  reports.push({name:'indexed title search',...(await measure(i=>store.search('customer.shop',`product ${i}`),100))});
  reports.push({name:'incremental 100-identity update',...(await measure(async i=>{
    const start=10000+i*100;
    const changes=Array.from({length:100},(_,j)=>({productId:`p${j}`,version:String(start+j+1),deleted:false,product:{id:`p${j}`,title:`Product ${j} Green Tea`,barcode:`UNIT-${j}`,category:`Tea ${i}`}}));
    await store.apply('customer.shop',String(start),{changes,nextCursor:String(start+100),hasMore:false});
  },10))});
  const stats=await store.stats();
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  reports.push({name:'storage',...stats,databaseFileBytes:(await stat(path)).size,bytesPerProduct:Math.round(stats.bytes/total),notes:'10,000 identity-only products, mostly 3 barcode aliases; no supplier/pricing payload. Host SQLite, WAL checkpointed.'});
  db.close();db=null;
  reports.push({name:'database reopen and indexed first lookup',...(await measure(async()=>{
    const reopened=new DatabaseSync(path);try{const fresh=new SqliteCatalogStore(adapter(reopened));await fresh.byBarcode('customer.shop','OUTER-500');}finally{reopened.close();}
  },30))});
  const user={id:1,userType:'CUSTOMER'};
  const token=`x.${Buffer.from(JSON.stringify({...user,exp:Date.now()/1000+3600})).toString('base64url')}.x`;
  const storage={migrateLegacyToken:async()=>delay(2),getToken:async()=>{await delay(2);return token;},getUser:async()=>{await delay(2);return JSON.stringify(user);}};
  reports.push({name:'before: launch dependency simulation',...(await measure(async()=>{await readLocalSession(storage);await delay(120);await delay(120);await delay(600);},5)),notes:'Two simulated 120ms network gates plus prior 600ms splash; excludes native launch, JS parse and rendering. Actual slow links can be much longer.'});
  reports.push({name:'after: launch dependency simulation',...(await measure(async()=>{await readLocalSession(storage);await delay(2);await delay(120);},10)),notes:'Local session/directory plus 120ms fade; no foreground network. Not a measured device startup.'});
  const report={environment:{node:process.version,platform:process.platform,arch:process.arch},measuredAt:new Date().toISOString(),reports};
  await writeFile(new URL('../docs/performance/identity-benchmark.json',import.meta.url),JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify(report,null,2));
}finally{if(db)db.close();await rm(temp,{recursive:true,force:true});}
