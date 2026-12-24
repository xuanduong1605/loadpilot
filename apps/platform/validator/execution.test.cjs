const {test}=require('node:test');
const assert=require('node:assert/strict');
const {validateExecution}=require('./execution.cjs');
const input=source=>({source,targetUrl:'https://fixture.invalid/api',requestTimeoutMs:1000});
const check=source=>validateExecution(input(source));
const script=body=>`import http from 'k6/http'; export default function(){${body}}`;
test('accepts direct bounded requests and local checks without changing or executing source',()=>{
  const source=`import http from 'k6/http'; import {check,sleep} from 'k6'; import {Counter} from 'k6/metrics';
    const count=new Counter('requests');
    export default function(){const r=http.get('https://fixture.invalid/api/items?q=1',{timeout:'0.5s',redirects:0,headers:{Accept:'application/json'},tags:{operation:'read'}});
    check(r,{'status':r=>r.status===200});count.add(1);sleep(0.1);}`;
  assert.equal(check(source).policyAccepted,true);
  assert.equal(check('export default function() {}').policyAccepted,true);
  assert.equal(check('export default function() {while(true){}}').policyAccepted,true); // Parse only; runtime deadlines are independent.
});
test('all supported HTTP signatures require their exact explicit params position',()=>{
  for(const method of ['get','head'])assert.equal(check(script(`http.${method}('https://fixture.invalid/',{timeout:1000,redirects:0});`)).policyAccepted,true);
  for(const method of ['post','put','patch','del','options'])assert.equal(check(script(`http.${method}('https://fixture.invalid/',null,{timeout:'1000ms',redirects:0});`)).policyAccepted,true);
  for(const method of ['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS'])assert.equal(check(script(`http.request('${method}','https://fixture.invalid/',null,{timeout:1,redirects:0});`)).policyAccepted,true);
  for(const source of ["http.get('https://fixture.invalid/');","http.get('https://fixture.invalid/',null,{timeout:1,redirects:0});","http.post('https://fixture.invalid/',{timeout:1,redirects:0});","http.request('CONNECT','https://fixture.invalid/',null,{timeout:1,redirects:0});","http.batch([]);","http.asyncRequest('GET','https://fixture.invalid/');"])
    assert.equal(check(script(source)).policyAccepted,false);
});
test('every request site must state finite positive timeout and redirects zero',()=>{
  for(const timeout of ['0','-1','0.5','1e-300','1001','Infinity','NaN',"'1.001s'","'0s'","'0.001ms'","'1m'","'1e3ms'",'Math.min(1,2)','t'])assert.equal(check(script(`const t=1;http.get('https://fixture.invalid/',{timeout:${timeout},redirects:0});`)).policyAccepted,false);
  for(const params of ['{}','{timeout:1000}','{redirects:0}','{timeout:1,redirects:1}','{timeout:1,redirects:0,...{redirects:1}}','{timeout:1,timeout:60000,redirects:0}','{timeout:1,redirects:0,responseCallback:()=>true}'])assert.equal(check(script(`http.get('https://fixture.invalid/',${params});`)).policyAccepted,false);
  assert.equal(check(script("http.get('https://fixture.invalid/',{timeout:1,redirects:0});http.get('https://fixture.invalid/slow',{redirects:0});")).policyAccepted,false);
  // LP-05: exact timeout bound diagnostic preserves actual vs allowed milliseconds and line number
  const overBound = validateExecution({ source: script("http.get('https://fixture.invalid/ready',{timeout:5000,redirects:0});"), targetUrl: 'https://fixture.invalid/', requestTimeoutMs: 2000 });
  assert.equal(overBound.policyAccepted, false);
  assert.equal(overBound.findings[0].code, 'HTTP_TIMEOUT');
  assert.match(overBound.findings[0].message, /5000 ms/);
  assert.match(overBound.findings[0].message, /2000 ms/);
  const exactBound = validateExecution({ source: script("http.get('https://fixture.invalid/ready',{timeout:2000,redirects:0});"), targetUrl: 'https://fixture.invalid/', requestTimeoutMs: 2000 });
  assert.equal(exactBound.policyAccepted, true);
});
test('literal origin scope blocks credentials, fragments, alternate ports, redirects and dynamic URL coercion',()=>{
  for(const url of ["'http://fixture.invalid/'","'https://other.invalid/'","'https://fixture.invalid:444/'","'https://user:secret@fixture.invalid/'","'https://fixture.invalid/#private'","'//fixture.invalid/'","' https://fixture.invalid/'","'https://fixture.invalid\\\\@other.invalid/'","u","{toString(){return 'https://fixture.invalid/'}}"])
    assert.equal(check(script(`const u='https://fixture.invalid/';http.get(${url},{timeout:1,redirects:0});`)).policyAccepted,false);
  assert.equal(check(script("http.get('https://fixture.invalid:443/api',{timeout:1,redirects:0});")).policyAccepted,true);
});
const vary=(url,top='',body='')=>check(`import http from 'k6/http';${top} export default function(){${body}http.get(${url},{timeout:1,redirects:0,tags:{name:'GET /products/{id}'}});}`);
const LISTS="const ids=['a-1','b_2',30];const products=[{id:7,q:'red shirt'},{id:'x',q:'50% off/&'}];";
test('a path or query can vary by number or by a value of a fixed list',()=>{
  for(const url of ['`https://fixture.invalid/products/${1+__ITER%50}`','`https://fixture.invalid/products/${Math.floor(Math.random()*100)}/reviews?page=${__VU}`',
    '`https://fixture.invalid/products/${ids[__ITER%ids.length]}`','`https://fixture.invalid/${products[Math.floor(Math.random()*products.length)].id}`',
    '`https://fixture.invalid/search?q=${encodeURIComponent(products[__ITER%2].q)}`','`https://fixture.invalid/products/7`'])
    assert.deepEqual(vary(url,LISTS).findings,[],url);
  assert.deepEqual(vary('`https://fixture.invalid/${id}/${p.id}`',LISTS,'const n=__ITER%2;const id=ids[n];const p=products[n];').findings,[]);
  assert.deepEqual(check(`import http from 'k6/http';${LISTS} export default function(){for(const p of products){http.get(\`https://fixture.invalid/\${p.id}\`,{timeout:1,redirects:0,tags:{name:'product'}});}}`).findings,[]);
});
test('no varying URL can change the host',()=>{
  const top=LISTS+"const base='https://other.invalid';const hosts=['other.invalid','fixture.invalid'];const tails=['.other.invalid/','@other.invalid/'];";
  for(const url of ['`${base}/products`','`https://${hosts[0]}/`','`https://fixture.invalid${tails[0]}`','`https://fixture.invalid${tails[1]}`','`https://fixture.invalid:${443}/`','`https://${1}fixture.invalid/`',
    '`https://fixture.invalid?${1}`','`https://other.invalid/${1}`','`https://user:secret@fixture.invalid/${1}`','`http://fixture.invalid/${1}`','`//fixture.invalid/${1}`','`https:/${1}/fixture.invalid/`','`https://fixture.invalid/${1}#x`',
    "'https://fixture.invalid/'+ids[0]","'https://'+hosts[0]+'/'",'ids[0]','`${1}https://fixture.invalid/`','String.raw`https://fixture.invalid/${1}`'])
    assert.equal(vary(url,top).policyAccepted,false,url);
});
test('varying values must be readable in the script and the request must be named',()=>{
  const bad=(url,top,body)=>assert.equal(vary(url,top,body).findings[0]?.code,'HTTP_URL_VALUE',url+(body??''));
  bad('`https://fixture.invalid/${products[0].q}`',LISTS);bad('`https://fixture.invalid/${products[0].missing}`',LISTS);bad('`https://fixture.invalid/${products[0]}`',LISTS);
  bad('`https://fixture.invalid/${v}`',"const parts=['a','..'];",'const v=parts[0];');bad('`https://fixture.invalid/${encodeURIComponent(parts[0])}`',"const parts=['..'];");
  bad('`https://fixture.invalid/${v}`','','let v=1;v=JSON.parse("{}");');bad('`https://fixture.invalid/${JSON.stringify({a:1})}`','');
  bad('`https://fixture.invalid/${ids[0]}`',LISTS,"ids.push('../admin');");bad('`https://fixture.invalid/${ids[0]}`',LISTS,'const same=ids;');
  bad('`https://fixture.invalid/${n}`','const n=1;','{const n=JSON.parse("2");}');bad('`https://fixture.invalid/${1+ids[0]}`',LISTS);
  assert.deepEqual(check(script('http.get(`https://fixture.invalid/${__ITER}`,{timeout:1,redirects:0});')).findings.map(f=>f.code),['HTTP_NAME']);
});
test('square brackets accept only a number',()=>{
  for(const body of ["const o={};const k='constructor';o[k];","const o={};o['a'];","const o={length:'constructor'};(()=>{})[o.length]('return this');","const o={};o[__ITER+'constructor'];","const Math={};","encodeURIComponent.call(null,'x');","const e=encodeURIComponent;","const ids=[1];ids[0]=2;"])
    assert.equal(check(script(body)).policyAccepted,false,body);
  assert.deepEqual(check(script('const rows=JSON.parse("[1]");const first=rows[0];rows[rows.length-1];')).findings,[]);
});
test('scripts cannot write into the measurements Loadpilot reads',()=>{
  for(const name of ['http_reqs','http_req_failed','iterations','checks','loadpilot_started'])assert.equal(check(`import {Counter} from 'k6/metrics';const c=new Counter('${name}');export default function(){}`).policyAccepted,false,name);
  for(const tag of ['scenario','loadpilot_phase'])assert.equal(check(script(`http.get('https://fixture.invalid/',{timeout:1,redirects:0,tags:{${tag}:'x'}});`)).policyAccepted,false,tag);
});
test('a script built to make the check slow is still answered quickly',()=>{
  const chain=Array.from({length:60},(_,i)=>`const n${i}=n${i+1}+n${i+1};`).join('');
  const calls=Array.from({length:400},()=>"http.get(`https://fixture.invalid/${n0}/${ids[n0]}`,{timeout:1,redirects:0,tags:{name:'x'}});").join('');
  const before=Date.now();
  assert.equal(check(`import http from 'k6/http';const ids=['a'];export default function(){${chain}${calls}}`).policyAccepted,false);
  assert.ok(Date.now()-before<2000);
});
test('HTTP module and parameter capabilities cannot escape through aliases or prototype tricks',()=>{
  for(const body of ["const h=http;h.get('https://other.invalid/');","const get=http.get;get('https://other.invalid/');","const {get}=http;","http['get']('https://other.invalid/');","http.get.call(null,'https://other.invalid/');","http.get=()=>{};","const p={timeout:1,redirects:0};http.get('https://fixture.invalid/',p);","Object.assign(http,{});","Reflect.get(http,'get')('https://other.invalid/');","const x=(()=>{}).constructor('return this')();","const k='con'+'structor';const f=(()=>{})[k]('return this');","let h={get: http.get};","const args=['https://other.invalid/'];http.get(...args);","({}).__lookupGetter__('constructor');"])
    assert.equal(check(script(body)).policyAccepted,false);
});
test('lexical scope does not mistake a declaration in another function or block for a safe global',()=>{
  for(const source of ["function a(Date){} export default function(){Date.now();}","function a(Object){} export default function(){Object.getOwnPropertyDescriptor(()=>{},'constructor');}","function a(){let globalThis={};} export default function(){globalThis.fetch('https://other.invalid');}","export default function(){ {let fetch=()=>{};} fetch('https://other.invalid/');}","import http from 'k6/http';function f(http){return http;}export default function(){}"])
    assert.equal(check(source).policyAccepted,false);
  assert.equal(check("function local(x){return x+1;}export default function(){let x=1;{let y=local(x);x=y;}for(let i=0;i<3;i++){x++;}}").policyAccepted,true);
});
test('only explicit helper imports and metric construction are permitted',()=>{
  for(const source of ["import x from 'k6/execution';export default function(){}","import {get} from 'k6/http';export default function(){}","import 'k6/http';export default function(){}","import x from './module.js';export default function(){}","export default function(){import('k6/http');}","export const options={vus:100};export default function(){}","export default async function(){}","export default function*(){}","export default function(){new Date();}","export default function(){console.log('private');}","export default function(){__ENV.TOKEN;}"])
    assert.equal(check(source).policyAccepted,false);
});
test('module initialization cannot perform calls, loops or hidden helper work',()=>{
  for(const source of ["while(true){}export default function(){}","function work(){while(true){}}const r=work();export default function(){}","import http from 'k6/http';const r=http.get('https://fixture.invalid/',{timeout:1,redirects:0});export default function(){}","const r=JSON.parse('{}');export default function(){}"])
    assert.equal(check(source).policyAccepted,false);
  assert.equal(check("const data={text:'UTF-8',items:[1,2,3]};const helper=x=>x+1;export default function(){helper(data.items.length);}").policyAccepted,true);
});
test('routing headers, nonliteral overrides, accessor params and extra fields are refused',()=>{
  for(const params of ["{timeout:1,redirects:0,headers:{Host:'other.invalid'}}","{timeout:1,redirects:0,headers:{':authority':'other.invalid'}}","{timeout:1,redirects:0,headers:{X:'line\\r\\nInjected:1'}}","{timeout:1,redirects:0,headers:h}","{get timeout(){return 1},redirects:0}","{timeout:1,redirects:0,['headers']:{}}","{timeout:1,redirects:0,__proto__:{}}","{timeout:1,redirects:0,tags:{x:__VU}}"])
    assert.equal(check(script(`const h={};http.get('https://fixture.invalid/',${params});`)).policyAccepted,false);
});
test('bounds input, findings and diagnostic privacy',()=>{
  for(const requestTimeoutMs of [0,120001,NaN,Infinity,1.5])assert.equal(validateExecution({...input('export default function(){}'),requestTimeoutMs}).policyAccepted,false);
  assert.equal(check('x'.repeat(65537)).policyAccepted,false);
  const result=check(script("http.get('https://secret-marker.invalid/',{timeout:60000,redirects:3});".repeat(40)));
  assert.ok(result.findings.length<=16);assert.ok(!JSON.stringify(result).includes('secret-marker'));
});

const withAccount=body=>`import http from 'k6/http';import {check,group,fail} from 'k6';import {Trend} from 'k6/metrics';import {account} from './account.js';const wait=new Trend('wait');export default function(){${body}}`;
const params="{timeout:1000,redirects:0,responseType:'text'}";
const login=`const login=http.post('https://fixture.invalid/login',JSON.stringify({user:{name:account.username},password:account.password}),${params});`;
test('a test account can log in and its token can only authorize requests',()=>{
  for(const body of [login,`http.put('https://fixture.invalid/login',{username:account.username,password:account.password},${params});`,
    `${login}const token=login.json('token');http.get('https://fixture.invalid/orders',{timeout:1,redirects:0,headers:{Accept:'a',Authorization:\`Bearer \${token}\`}});check(login,{'logged in':r=>r.status===200});group('orders',()=>{});wait.add(1);fail('stopped');`])
    assert.deepEqual(check(withAccount(body)).findings,[]);
});
test('the account cannot reach a URL, header, label, metric, variable or another request part',()=>{
  const get=(url,extra='')=>`http.get(${url},{timeout:1,redirects:0${extra}});`;
  for(const body of ['const a=account;','const a=account.password;',"account['password'];",'account.token;','JSON.stringify(account.password);','JSON.stringify({p:account.password});',
    `http.post('https://fixture.invalid/',account.password,${params});`,`http.post('https://fixture.invalid/',JSON.stringify(account),${params});`,`http.post('https://fixture.invalid/',{account},${params});`,
    `http.post('https://fixture.invalid/',{p:account.password+'x'},${params});`,`http.post('https://fixture.invalid/',JSON.stringify({p:account.password},null),${params});`,
    get('`https://fixture.invalid/${account.username}`',",tags:{name:'x'}"),get('`https://fixture.invalid/${encodeURIComponent(account.password)}`',",tags:{name:'x'}"),
    get("'https://fixture.invalid/'",',headers:{Authorization:`Bearer ${account.password}`}'),get("'https://fixture.invalid/'",',tags:{name:account.username}'),
    'check(1,{[account.password]:()=>true});','fail(account.password);','group(account.username,()=>{});','wait.add(1,{p:account.password});'])
    assert.equal(check(withAccount(body)).policyAccepted,false,body);
});
test('values from a login response cannot become labels or other headers',()=>{
  for(const body of ["check(login,JSON.parse(login.body));","check(login,{ok:()=>true},{t:login.body});",'group(login.body,()=>{});','fail(login.body);','wait.add(1,{t:login.body});',
    "http.get('https://fixture.invalid/',{timeout:1,redirects:0,headers:{Host:`Bearer ${login.body}`}});","http.get('https://fixture.invalid/',{timeout:1,redirects:0,headers:{'X-Token':`Bearer ${login.body}`}});","http.get('https://fixture.invalid/',{timeout:1,redirects:0,headers:{Authorization:login.body}});"])
    assert.equal(check(withAccount(login+body)).policyAccepted,false,body);
  assert.equal(check(script("const t='x';http.get('https://fixture.invalid/',{timeout:1,redirects:0,headers:{Authorization:`Bearer ${t}`}});")).policyAccepted,false);
  for(const line of ["import {account} from './other.js'","import account from './account.js'","import {password} from './account.js'","import {account} from '../account.js'"])assert.equal(check(`${line};export default function(){}`).policyAccepted,false,line);
});
