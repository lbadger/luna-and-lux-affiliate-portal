import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DynamoDBClient, CreateTableCommand, DescribeTableCommand, DeleteTableCommand, waitUntilTableExists } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, TransactWriteCommand, ScanCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { collections, type Row } from './schema.js';

export class StoreError extends Error { constructor(message: string, public code = 'STORE_INTEGRITY') { super(message); } }
class Conflict extends Error {}
type Snapshot = { version?: string; nextId: number; rows: Map<string, Row>; original: Map<string, Row> };
export interface StoreOptions { region: string; table: string; endpoint?: string; local: boolean; test?: boolean }
export interface Database {
  (collection: string): Query;
  transaction<T>(callback: (transaction: Database) => Promise<T>): Promise<T>;
  health(): Promise<void>;
  initialize(): Promise<void>;
  destroy(): Promise<void>;
}
const clone = <T>(v:T):T => structuredClone(v);
const keyOf = (table:string,row:Row) => String(row[collections[table].key]);
const same = (a:any,b:any) => typeof a === 'boolean' || typeof b === 'boolean' ? Number(a) === Number(b) : a === b;
const itemKey = (table:string,key:string) => ({pk:table,sk:`ROW#${key}`});

class Context {
  snapshots = new Map<string, Promise<Snapshot>>();
  constructor(readonly engine: Engine) {}
  load(table:string):Promise<Snapshot> {
    if (!collections[table]) throw new StoreError('Unknown collection.');
    let promise=this.snapshots.get(table);
    if (!promise) { promise=this.engine.load(table); this.snapshots.set(table,promise); }
    return promise;
  }
  async remove(table:string,key:string):Promise<void> {
    const state=await this.load(table), row=state.rows.get(key); if (!row) return;
    for (const [child,definition] of Object.entries(collections)) {
      for (const reference of definition.refs.filter(r=>r.table===table)) {
        const children=await this.load(child);
        for (const [childKey,entry] of children.rows) if (same(entry[reference.field],row[collections[table].key])) {
          if (reference.deletion==='cascade') await this.remove(child,childKey);
          else if (reference.deletion==='null') children.rows.set(childKey,{...entry,[reference.field]:null});
          else throw new StoreError('A referenced record cannot be deleted.');
        }
      }
    }
    state.rows.delete(key);
  }
  async validate():Promise<void> {
    for (const [table,promise] of this.snapshots) {
      const state=await promise, definition=collections[table];
      for (const row of state.rows.values()) {
        if (JSON.stringify(row)===JSON.stringify(state.original.get(keyOf(table,row)))) continue;
        for (const field of [definition.key,...definition.required]) if (row[field]===null || row[field]===undefined) throw new StoreError('A required record field is missing.');
        for (const fields of definition.unique) {
          if (fields.some(field=>row[field]==null)) continue;
          if ([...state.rows.values()].some(other=>keyOf(table,other)!==keyOf(table,row) && fields.every(field=>same(row[field],other[field])))) throw new StoreError('This record already exists.','STORE_DUPLICATE');
        }
        for (const reference of definition.refs) if (row[reference.field]!=null) {
          const parent=await this.load(reference.table);
          if (!parent.rows.has(String(row[reference.field]))) throw new StoreError('The referenced record does not exist.');
        }
        // Early conservative bound; DynamoDB enforces its exact 400 KB item limit too.
        if (Buffer.byteLength(JSON.stringify(row))>350_000) throw new StoreError('This record exceeds the supported size.','STORE_CAPACITY');
      }
    }
  }
}

export class Engine {
  readonly client:DynamoDBClient;
  readonly document:DynamoDBDocumentClient;
  constructor(readonly options:StoreOptions) {
    if (options.local && !options.endpoint) throw new StoreError('Local DynamoDB requires an endpoint.');
    this.client=new DynamoDBClient({region:options.region,...(options.local ? {endpoint:options.endpoint,credentials:{accessKeyId:'local',secretAccessKey:'local'}} : {}),maxAttempts:3});
    this.document=DynamoDBDocumentClient.from(this.client,{marshallOptions:{removeUndefinedValues:true}});
  }
  async initialize() {
    try { await this.client.send(new DescribeTableCommand({TableName:this.options.table})); }
    catch(e:any) {
      if(e.name!=='ResourceNotFoundException') throw e;
      try { await this.client.send(new CreateTableCommand({TableName:this.options.table,KeySchema:[{AttributeName:'pk',KeyType:'HASH'},{AttributeName:'sk',KeyType:'RANGE'}],AttributeDefinitions:[{AttributeName:'pk',AttributeType:'S'},{AttributeName:'sk',AttributeType:'S'}],BillingMode:'PAY_PER_REQUEST'})); }
      catch(e:any) { if(e.name!=='ResourceInUseException') throw e; }
    }
    await waitUntilTableExists({client:this.client,maxWaitTime:60,minDelay:1,maxDelay:2},{TableName:this.options.table});
    const result=await this.client.send(new DescribeTableCommand({TableName:this.options.table}));
    if (JSON.stringify(result.Table?.KeySchema)!==JSON.stringify([{AttributeName:'pk',KeyType:'HASH'},{AttributeName:'sk',KeyType:'RANGE'}])) throw new StoreError('The destination table has an incompatible key schema.');
  }
  async health() { await this.document.send(new GetCommand({TableName:this.options.table,Key:{pk:'sync_state',sk:'META'},ConsistentRead:true})); }
  async metadata(table:string) { return (await this.document.send(new GetCommand({TableName:this.options.table,Key:{pk:table,sk:'META'},ConsistentRead:true}))).Item; }
  async load(table:string):Promise<Snapshot> {
    const before=await this.metadata(table); const rows=new Map<string,Row>(); let cursor:Row|undefined;
    do {
      const result=await this.document.send(new QueryCommand({TableName:this.options.table,KeyConditionExpression:'pk = :p AND begins_with(sk, :r)',ExpressionAttributeValues:{':p':table,':r':'ROW#'},ConsistentRead:true,ExclusiveStartKey:cursor}));
      for(const item of result.Items||[]) rows.set(item.sk.slice(4),item.data);
      cursor=result.LastEvaluatedKey;
    } while(cursor);
    const after=await this.metadata(table);
    if (before?.version!==after?.version) throw new Conflict();
    return {version:before?.version,nextId:before?.nextId||0,rows,original:clone(rows)};
  }
  async commit(context:Context,validate=true) {
    if(validate) await context.validate();
    const actions:any[]=[];
    for(const [table,promise] of context.snapshots) {
      const state=await promise; let dirty=false;
      for(const [key,row] of state.rows) if(JSON.stringify(row)!==JSON.stringify(state.original.get(key))) {
        dirty=true;actions.push({Put:{TableName:this.options.table,Item:{...itemKey(table,key),data:row}}});
      }
      for(const key of state.original.keys()) if(!state.rows.has(key)) {dirty=true;actions.push({Delete:{TableName:this.options.table,Key:itemKey(table,key)}});}
      const condition=state.version ? {ConditionExpression:'#v = :v',ExpressionAttributeNames:{'#v':'version'},ExpressionAttributeValues:{':v':state.version}} : {ConditionExpression:'attribute_not_exists(pk)'};
      if(dirty) actions.push({Put:{TableName:this.options.table,Item:{pk:table,sk:'META',version:randomUUID(),nextId:state.nextId},...condition}});
      else actions.push({ConditionCheck:{TableName:this.options.table,Key:{pk:table,sk:'META'},...condition}});
    }
    if(!actions.length) return;
    if(actions.length>100 || Buffer.byteLength(JSON.stringify(actions))>3_500_000) throw new StoreError('This operation is too large for one atomic transaction. No changes were saved.','STORE_CAPACITY');
    try { await this.document.send(new TransactWriteCommand({TransactItems:actions,ClientRequestToken:randomUUID()})); }
    catch(e:any) {
      if(e.name==='TransactionConflictException' || (e.name==='TransactionCanceledException' && e.CancellationReasons?.some((r:any)=>['ConditionalCheckFailed','TransactionConflict'].includes(r.Code)))) throw new Conflict();
      throw e;
    }
  }
  async run<T>(work:(context:Context)=>Promise<T>):Promise<T> {
    for(let attempt=0;attempt<12;attempt++) {
      const context=new Context(this);
      try {
        let result:T;
        try {result=await work(context);} catch(error) {
          if(error instanceof Conflict) throw error;
          // Validate the read set before surfacing a business rejection from a stale snapshot.
          const check=new Context(this);
          for(const [name,promise] of context.snapshots) {
            const state=await promise;check.snapshots.set(name,Promise.resolve({...state,rows:state.original}));
          }
          await this.commit(check,false);throw error;
        }
        await this.commit(context);return result;
      } catch(e) {
        if(!(e instanceof Conflict)) throw e;
        if(attempt===11) throw new StoreError('Concurrent changes could not be resolved. Please retry.','STORE_CONFLICT');
        await delay(Math.min(200,5*2**attempt)+Math.random()*30);
      }
    }
    throw new StoreError('Transaction failed.');
  }
  database(context?:Context):Database {
    const database=((name:string)=>new Query(this,name,context)) as Database;
    database.transaction=callback=>context ? callback(database) : this.run(ctx=>callback(this.database(ctx)));
    database.health=()=>this.health();database.initialize=()=>this.initialize();
    database.destroy=async()=>{
      if(this.options.test) {
        if(!this.options.local || !/^luna-test-\d+$/.test(this.options.table)) throw new StoreError('Refusing to remove a non-test table.');
        await this.client.send(new DeleteTableCommand({TableName:this.options.table}));
      }
      this.client.destroy();
    };
    return database;
  }
  // Portable snapshot format includes counters and revision metadata. Call only with all writers stopped.
  async exportItems():Promise<Row[]> {
    const items:Row[]=[];let cursor:Row|undefined;
    do {const r=await this.document.send(new ScanCommand({TableName:this.options.table,ConsistentRead:true,ExclusiveStartKey:cursor}));items.push(...(r.Items||[]));cursor=r.LastEvaluatedKey;}while(cursor);
    return items;
  }
  async importItems(items:Row[]) {
    if((await this.document.send(new ScanCommand({TableName:this.options.table,Limit:1,ConsistentRead:true}))).Count) throw new StoreError('Restore requires an empty destination table.');
    const keys=new Set<string>();
    for(const item of items) {
      if(!collections[item.pk] || typeof item.sk!=='string' || !(item.sk==='META'||item.sk.startsWith('ROW#'))) throw new StoreError('Invalid snapshot item.');
      const key=item.pk+'\0'+item.sk;
      if(keys.has(key))throw new StoreError('Duplicate snapshot key.');keys.add(key);
      if(item.sk==='META') {
        if(typeof item.version!=='string'||!Number.isSafeInteger(item.nextId)||item.nextId<0)throw new StoreError('Invalid snapshot metadata.');
      } else if(!item.data || item.sk!==`ROW#${keyOf(item.pk,item.data)}`)throw new StoreError('Invalid snapshot record.');
    }
    for(const item of items)if(item.sk!=='META'&&!keys.has(item.pk+'\0META'))throw new StoreError('Snapshot is missing collection metadata.');
    for(const item of items) await this.document.send(new PutCommand({TableName:this.options.table,Item:item,ConditionExpression:'attribute_not_exists(pk)'}));
  }
}

type Predicate=(row:Row,context:Context,cache:Map<object,Promise<any>>)=>Promise<boolean>;
type Callback=(this:Query,builder:Query)=>unknown;
const field=(row:Row,name:string)=>row[name];
function compare(a:any,op:string,b:any):boolean {
  if(op==='=' || op==='==') return same(a,b);
  if(op==='!=' || op==='<>') return !same(a,b);
  if(a==null||b==null) return false;
  if(op==='>') return a>b;if(op==='>=') return a>=b;if(op==='<') return a<b;if(op==='<=') return a<=b;
  throw new StoreError('Unsupported comparison.');
}
function parts(value:string) {const [name,alias]=value.split(/\s+as\s+/i);return {name,alias:alias||name};}
function projected(row:Row,fields:string[]):Row {
  const result:Row={};
  for(const value of fields) {
    const {name,alias}=parts(value);
    if(name==='*') {for(const [key,v] of Object.entries(row)) if(!key.includes('.')) result[key]=v;}
    else if(name.endsWith('.*')) {const prefix=name.slice(0,-1);for(const [key,v] of Object.entries(row)) if(key.startsWith(prefix))result[key.slice(prefix.length)]=v;}
    else result[alias===name ? name.split('.').at(-1)! : alias]=row[name]??null;
  }
  return result;
}
export class Query<T=Row[]> implements PromiseLike<T> {
  private groups:Predicate[][]=[[]]; private fields:string[]=[];private joins:{source:string;left:string;right:string;outer:boolean}[]=[];
  private aggregates:{operation:string;source:string;alias:string}[]=[];private grouping:string[]=[];private ordering:{field:string;direction:string}[]=[];
  private take?:number;private skip=0;private one=false;private mode='read';private values:any;private conflictFields:string[]=[];private conflictMode='';private mergeValues?:Row;
  constructor(readonly engine:Engine,readonly source:string,readonly context?:Context) {}
  clone():Query<T> {const q=new Query<T>(this.engine,this.source,this.context);Object.assign(q,this);q.groups=this.groups.map(x=>[...x]);q.fields=[...this.fields];q.joins=[...this.joins];q.aggregates=[...this.aggregates];q.grouping=[...this.grouping];q.ordering=[...this.ordering];return q;}
  private add(predicate:Predicate,or=false):this {if(or)this.groups.push([]);this.groups.at(-1)!.push(predicate);return this;}
  private condition(args:any[],or=false):this {
    const [a,b,c]=args;
    if(typeof a==='function') {const q=new Query(this.engine,this.source,this.context);(a as Callback).call(q,q);return this.add((row,ctx,cache)=>q.matches(row,ctx,cache),or);}
    if(typeof a==='object'&&a!==null) return this.add(async row=>Object.entries(a).every(([key,value])=>same(field(row,key),value)),or);
    return this.add(async row=>compare(field(row,a),c===undefined?'=':b,c===undefined?b:c),or);
  }
  where(callback:Callback):this;
  where(values:Row):this;
  where(field:string,value:any):this;
  where(field:string,operator:string,value:any):this;
  where(...args:any[]):this {return this.condition(args);}
  andWhere(callback:Callback):this;
  andWhere(values:Row):this;
  andWhere(field:string,value:any):this;
  andWhere(field:string,operator:string,value:any):this;
  andWhere(...args:any[]):this{return this.condition(args);}
  orWhere(callback:Callback):this;
  orWhere(values:Row):this;
  orWhere(field:string,value:any):this;
  orWhere(field:string,operator:string,value:any):this;
  orWhere(...args:any[]):this{return this.condition(args,true);}
  whereNot(name:string,value:any) {return this.where(name,'!=',value);}
  whereNull(name:string) {return this.add(async row=>field(row,name)==null);}
  whereNotNull(name:string) {return this.add(async row=>field(row,name)!=null);}
  whereBetween(name:string,range:any[]) {return this.where(name,'>=',range[0]).where(name,'<=',range[1]);}
  private inValues(name:string,values:any[]|Query,or=false):this {
    return this.add(async(row,ctx,cache)=>{
      let candidates:any[];
      if(values instanceof Query) {let result=cache.get(values);if(!result){result=values.execute(ctx);cache.set(values,result);}candidates=(await result).map((r:Row)=>Object.values(r)[0]);}
      else candidates=values;
      return candidates.some(v=>same(field(row,name),v));
    },or);
  }
  whereIn(name:string,values:any[]|Query) {return this.inValues(name,values);}
  orWhereIn(name:string,values:any[]|Query) {return this.inValues(name,values,true);}
  // Literal substring search; no SQL strings are accepted or executed.
  private search([name,pattern]:string[],or=false) {
    const needle=pattern.slice(1,-1).replace(/!([!%_])/g,'$1').toLowerCase();
    return this.add(async row=>String(field(row,name)??'').toLowerCase().includes(needle),or);
  }
  whereSearch(values:string[]) {return this.search(values);}
  orWhereSearch(values:string[]) {return this.search(values,true);}
  modify(callback:(builder:Query<T>)=>unknown):this {callback(this);return this;}
  select(...fields:(string|string[])[]):this {this.fields.push(...fields.flat());return this;}
  first(...fields:string[]):Query<any> {this.one=true;if(fields.length)this.select(...fields);return this as unknown as Query<any>;}
  orderBy(field:string,direction='asc'):this {this.ordering.push({field,direction});return this;}
  limit(value:number):this {this.take=value;return this;}
  offset(value:number):this {this.skip=value;return this;}
  groupBy(...fields:string[]):this {this.grouping.push(...fields);return this;}
  private aggregate(operation:string,value:string|Record<string,string>):this {
    if(typeof value==='string') {const p=parts(value);this.aggregates.push({operation,source:p.name,alias:p.alias});}
    else for(const [alias,source] of Object.entries(value))this.aggregates.push({operation,source,alias});
    return this;
  }
  count(value:string|Record<string,string>) {return this.aggregate('count',value);}
  countDistinct(value:string|Record<string,string>) {return this.aggregate('distinct',value);}
  sum(value:string|Record<string,string>) {return this.aggregate('sum',value);}
  min(value:string|Record<string,string>) {return this.aggregate('min',value);}
  join(source:string,left:string,right:string):this {this.joins.push({source,left,right,outer:false});return this;}
  leftJoin(source:string,left:string,right:string):this {this.joins.push({source,left,right,outer:true});return this;}
  forUpdate():this {if(!this.context)throw new StoreError('Protected reads require a transaction.');return this;}
  insert(values:Row|Row[]):Query<number[]> {this.mode='insert';this.values=Array.isArray(values)?values:[values];return this as unknown as Query<number[]>;}
  update(values:Row):Query<number> {this.mode='update';this.values=values;return this as unknown as Query<number>;}
  delete():Query<number> {this.mode='delete';return this as unknown as Query<number>;}
  onConflict(fields:string|string[]):this {this.conflictFields=Array.isArray(fields)?fields:[fields];return this;}
  ignore():this {this.conflictMode='ignore';return this;}
  merge(values?:Row):this {this.conflictMode='merge';this.mergeValues=values;return this;}
  private async matches(row:Row,ctx:Context,cache:Map<object,Promise<any>>) {
    for(const group of this.groups) {let match=true;for(const predicate of group)if(!await predicate(row,ctx,cache)){match=false;break;}if(match)return true;}return false;
  }
  private decorate(row:Row,source:string) {const {name,alias}=parts(source);return {...row,...Object.fromEntries(Object.entries(row).flatMap(([k,v])=>[[`${name}.${k}`,v],[`${alias}.${k}`,v]]))};}
  async execute(ctx:Context):Promise<any> {
    const {name:table}=parts(this.source);const definition=collections[table];const state=await ctx.load(table);
    if(this.mode==='insert') {
      const ids:number[]=[];
      for(const input of this.values) {
        const conflict=this.conflictFields.length ? [...state.rows.values()].find(row=>this.conflictFields.every(f=>input[f]!=null&&same(row[f],input[f]))) : undefined;
        if(conflict&&this.conflictMode==='ignore')continue;
        if(conflict&&this.conflictMode==='merge') {const merged={...conflict,...(this.mergeValues||input)};state.rows.set(keyOf(table,merged),merged);ids.push(merged[definition.key]);continue;}
        const row={...clone(definition.defaults),...clone(input)};
        if(row[definition.key]===undefined&&definition.key==='id')row.id=++state.nextId;
        if(typeof row.id==='number')state.nextId=Math.max(state.nextId,row.id);
        const key=keyOf(table,row);
        if(state.rows.has(key))throw new StoreError('This record already exists.','STORE_DUPLICATE');
        for(const fields of definition.unique)if(fields.every(f=>row[f]!=null)&&[...state.rows.values()].some(other=>fields.every(f=>same(row[f],other[f]))))throw new StoreError('This record already exists.','STORE_DUPLICATE');
        state.rows.set(key,row);ids.push(row[definition.key]);
      }
      return ids;
    }
    // A payout manifest settles immutable ledger entries in one write, regardless of
    // the number of entries. The read view exposes payout_id for existing reports.
    let records=[...state.rows.values()].map(row=>clone(row));
    if(table==='commission_entries') {
      const payouts=await ctx.load('payouts');const settled=new Map<number,number>();
      for(const payout of payouts.rows.values())for(const id of payout.entry_ids||[]) {
        if(settled.has(id))throw new StoreError('A ledger entry has conflicting payout records.');
        settled.set(id,payout.id);
      }
      records=records.map(row=>({...row,payout_id:row.payout_id??settled.get(row.id)??null}));
    }
    let rows=records.map(row=>this.decorate(row,this.source));
    for(const join of this.joins) {
      const joined=await ctx.load(parts(join.source).name);const result:Row[]=[];
      for(const row of rows) {
        let found=false;
        for(const next of joined.rows.values()) {const candidate={...this.decorate(next,join.source),...row};if(candidate[join.left]!=null&&same(candidate[join.left],candidate[join.right])){result.push(candidate);found=true;}}
        if(!found&&join.outer)result.push(row);
      }
      rows=result;
    }
    const cache=new Map<object,Promise<any>>();const matching:Row[]=[];
    for(const row of rows)if(await this.matches(row,ctx,cache))matching.push(row);
    rows=matching;
    if(this.mode==='update'||this.mode==='delete') {
      if(this.joins.length)throw new StoreError('Joined writes are unsupported.');
      if(this.take!==undefined)rows=rows.slice(0,this.take);
      for(const row of rows) {
        const key=keyOf(table,row);
        if(this.mode==='delete')await ctx.remove(table,key);
        else {if(this.values[definition.key]!==undefined&&!same(this.values[definition.key],row[definition.key]))throw new StoreError('Record keys cannot be changed.');state.rows.set(key,{...state.rows.get(key),...clone(this.values)});}
      }
      return rows.length;
    }
    if(this.aggregates.length||this.grouping.length) {
      const groups=new Map<string,Row[]>();
      if(!this.grouping.length)groups.set('',rows);
      else for(const row of rows){const key=JSON.stringify(this.grouping.map(f=>row[f]));groups.set(key,[...(groups.get(key)||[]),row]);}
      rows=[...groups.values()].map(group=>{
        const result=projected(group[0]||{},this.fields.length?this.fields:this.grouping);
        for(const aggregate of this.aggregates) {
          const values=group.map(row=>row[aggregate.source]).filter(v=>v!=null);
          result[aggregate.alias]=aggregate.operation==='count'?(aggregate.source==='*'?group.length:values.length):aggregate.operation==='distinct'?new Set(values).size:aggregate.operation==='sum'?values.reduce((a,b)=>a+Number(b),0):values.length?Math.min(...values.map(Number)):null;
        }
        return result;
      });
    }
    rows.sort((a,b)=>{for(const order of this.ordering){const av=a[order.field],bv=b[order.field];if(av===bv)continue;const cmp=av==null?-1:bv==null?1:av<bv?-1:1;return order.direction==='desc'?-cmp:cmp;}return 0;});
    rows=rows.slice(this.skip,this.take===undefined?undefined:this.skip+this.take);
    if(!this.aggregates.length&&!this.grouping.length)rows=rows.map(row=>projected(row,this.fields.length?this.fields:['*']));
    return this.one?rows[0]:rows;
  }
  then<TResult1=T,TResult2=never>(onfulfilled?:((value:T)=>TResult1|PromiseLike<TResult1>)|null,onrejected?:((reason:any)=>TResult2|PromiseLike<TResult2>)|null):Promise<TResult1|TResult2> {
    const result=this.context?this.execute(this.context):this.engine.run(ctx=>this.execute(ctx));
    return result.then(onfulfilled,onrejected);
  }
}
