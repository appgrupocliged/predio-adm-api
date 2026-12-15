import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {solicitarClinicaReal} from './abertura-real-clinica-hml.mjs';
const sql=new DatabaseSync(':memory:');
for(const name of ['001_qr_requests.sql','002_qr_events_automaticos.sql','008_conclusao_colaboradora_real.sql','009_clinica_live.sql'])
 sql.exec(readFileSync(new URL('./migrations/'+name,import.meta.url),'utf8'));
const db={prepare(query){let a=[];return {
 bind(...params){a=params;return this},
 async first(){return sql.prepare(query).get(...a)||null},
 async run(){const m=sql.prepare(query).run(...a);return {meta:{changes:Number(m.changes)}}}
};}};
const env={
 CLIGED_AMBIENTE:'homologacao',HML_CLINIC_LIVE_ENABLED:'SIM_APROVADO',HML_CLINIC_LIVE_ALLOWED_LOCAL:'B.03',HML_DB:db,
 HML_TOMTICKET_TOKEN:'mock',HML_PILOT_CUSTOMER_ID:'clinica@example.test',
 HML_PILOT_DEPARTMENT_ID:'dep',HML_PILOT_OPERATOR_ID:'gleice',
 HML_GOOGLE_CHAT_WEBHOOK_URL:'https://chat.googleapis.com/v1/spaces/demo/messages?key=mock&token=mock'
};
const old=globalThis.fetch,calls=[];
let transferMode='normal',detailMode='match',precheckMode='unavailable';
const prechecks=[];
let replyMode='normal',replyDetailMode='confirmed',chatMode='normal';
if(process.argv.includes('--clinica-producao'))env.CLIGED_AMBIENTE='clinica-producao';
globalThis.fetch=async(url,init)=>{
 // Separar GET inicial para preservar asserts antigos dos efeitos externos.
 const preflight=String(url).startsWith('https://api.tomticket.com/v2.0/ticket/detail?')&&
  calls.at(-1)?.url.endsWith('/ticket/new');
 if(preflight){
  assert.equal(init.method,'GET');
  const id=new URL(String(url)).searchParams.get('ticket_id');
  prechecks.push({ticket_id:id});
  if(precheckMode==='unavailable')return new Response('{"error":true}',{status:503});
  if(precheckMode==='bad-json')return new Response('{invalid',{status:200});
  const data={id:precheckMode==='wrong-ticket'?'OUTRO-TICKET':id,
   operator:precheckMode==='no-operator'?null:
    {id:precheckMode==='wrong-operator'?'OUTRO-OPERADOR':env.HML_PILOT_OPERATOR_ID},
   department:{id:precheckMode==='wrong-dept'?'OUTRO-DEP':env.HML_PILOT_DEPARTMENT_ID}};
  return new Response(JSON.stringify({error:false,success:true,data}));
 }
 calls.push({url:String(url),body:init.body});
 if(String(url).endsWith('/ticket/new'))return new Response(JSON.stringify({ticket_id:'TEST-'+(4408+calls.filter(c=>c.url.endsWith('/ticket/new')).length)}));
 if(String(url).endsWith('/ticket/transfer')){
  if(transferMode==='timeout')throw Error('Simulação de timeout após transferência');
  if(transferMode==='empty')return new Response('',{status:200});
  if(transferMode==='bad-json')return new Response('{json quebrado',{status:200});
  if(transferMode==='http-error')return new Response('{"success":false,"error":true}',{status:500});
  return new Response('{"success":true}');
 }
 if(String(url).startsWith('https://api.tomticket.com/v2.0/ticket/detail?')){
  assert.equal(init.method,'GET');
  assert.equal(init.headers.Authorization,'Bearer mock');
  if(replyMode!=='normal'&&transferMode==='normal'){
   if(replyDetailMode==='unavailable')return new Response('{"error":true}',{status:503});
   if(replyDetailMode==='bad-json')return new Response('{bad-json',{status:200});
   const id=new URL(String(url)).searchParams.get('ticket_id');
   const latest=calls.filter(c=>c.url.endsWith('/ticket/reply/customer')).at(-1);
   const msg=latest?.body?.get('message');
   const replies=replyDetailMode==='none'?[]:[{
    sender_type:replyDetailMode==='wrong-sender'?'A':'C',
    message:replyDetailMode==='wrong-text'?'outro texto':msg
   }];
   const result={success:true,error:false,data:{id:replyDetailMode==='wrong-ticket'?'id-divergente':id,replies}};
   return new Response(JSON.stringify(result));
  }
  if(detailMode==='timeout')throw Error('Consulta de detalhe indisponível');
  if(detailMode==='http-error')return new Response('{"success":false,"error":true}',{status:502});
  const params=new URL(String(url)).searchParams;
  const id=params.get('ticket_id');
  const doc={id:detailMode==='wrong-ticket'?'OUTRO-TICKET':id,
   operator:detailMode==='missing-operator'?null:{id:detailMode==='wrong-operator'?'OUTRO-OPERADOR':env.HML_PILOT_OPERATOR_ID},
   department:{id:detailMode==='wrong-dept'?'OUTRO-DEP':env.HML_PILOT_DEPARTMENT_ID}};
  return new Response(JSON.stringify({error:false,success:true,data:doc}));
 }
 if(String(url).endsWith('/ticket/reply/customer')){
  if(replyMode==='timeout')throw Error('Simulated timeout after TomTicket received the reply');
  if(replyMode==='bad-json')return new Response('{invalid',{status:200});
  if(replyMode==='http-error')return new Response('{"success":false,"error":true}',{status:502});
  if(replyMode==='empty')return new Response('',{status:200});
  return new Response('{"success":true}');
 }
 if(String(url).startsWith('https://chat.googleapis.com/'))
  return chatMode==='error'?new Response('{"error":"temporarily unavailable"}',{status:503}):new Response('{"name":"ok"}');
 throw Error('External URL not expected');
};
const key='00000000-0000-4000-8000-000000000083';
const payload={idempotency_key:key,unit_code:'CLI-MCE',local_code:'B.03',items:['Papel higiênico']};
const post=body=>solicitarClinicaReal(new Request('https://hml.invalid/hml/clinica/solicitar',{
 method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}),env);
try{
 const created=await post(payload);assert.equal(created.status,201);assert.equal((await created.json()).estado,'ABERTA');
 assert.equal(calls.length,4);
 const chatText=JSON.parse(calls[3].body).text;
 assert.equal(chatText.includes('Chamado:'),env.CLIGED_AMBIENTE!=='clinica-producao');
 assert.ok(chatText.includes('Concluir:'));
 const row=sql.prepare('SELECT state,ticket_id FROM qr_requests WHERE idempotency_key=?').get(key);
 assert.equal(row.state,'ABERTA');assert.equal(row.ticket_id,'TEST-4409');
 assert.equal(sql.prepare('SELECT stage FROM hml_clinic_live_dispatch WHERE request_key=?').get(key).stage,'ATIVO');
 assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM hml_real_completion_links').get().n,1);
 const duplicate=await post(payload);assert.equal(duplicate.status,200);assert.equal(calls.length,4);
 const other=await post({...payload,idempotency_key:'00000000-0000-4000-8000-000000000084'});
 assert.equal(other.status,429);assert.equal(calls.length,4);
 assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM qr_requests').get().n,1);
 // O novo B.10 só é liberado com TODOS_10; TODOS_9 continua atendendo B.01–B.09.
 env.CLIGED_AMBIENTE='clinica-producao';
 env.HML_CLINIC_LIVE_ALLOWED_LOCAL='TODOS_9';
 const acolhimento={...payload,idempotency_key:'00000000-0000-4000-8000-000000000085',local_code:'B.10'};
 const denied=await post(acolhimento);assert.equal(denied.status,403);assert.equal(calls.length,4);
 env.HML_CLINIC_LIVE_ALLOWED_LOCAL='TODOS_10';
 const permitted=await post(acolhimento);
 assert.equal(permitted.status,201);
 assert.equal((await permitted.json()).estado,'ABERTA');
 assert.equal(calls.length,8);
 const bodyTomTicket=new URLSearchParams(calls[4].body);
 assert.equal(bodyTomTicket.get('subject'),'Solicitação - Clínica Matriz - B.10 — BANHEIRO — SALA ACOLHIMENTO');
 assert.ok(bodyTomTicket.get('message').includes('Local: B.10 — BANHEIRO — SALA ACOLHIMENTO'));
 assert.ok(JSON.parse(calls[7].body).text.includes('Local: B.10 — BANHEIRO — SALA ACOLHIMENTO'));
 assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM qr_requests').get().n,2);
 // S.01 é setor, não banheiro: somente TODOS_11 habilita S.01 em produção.
 const setor={...payload,idempotency_key:'00000000-0000-4000-8000-000000000086',local_code:'S.01',items:['limpeza']};
 const setorBloqueado=await post(setor);
 assert.equal(setorBloqueado.status,403);
 assert.equal(calls.length,8);
 env.HML_CLINIC_LIVE_ALLOWED_LOCAL='TODOS_11';
 const setorPermitido=await post(setor);
 assert.equal(setorPermitido.status,201);
 assert.equal((await setorPermitido.json()).estado,'ABERTA');
 assert.equal(calls.length,12);
 const mensagemSetor=new URLSearchParams(calls[8].body);
 assert.equal(mensagemSetor.get('subject'),'Solicitação - Clínica Matriz - S.01 — SETOR — SALA CTA');
 assert.ok(mensagemSetor.get('message').includes('Local: S.01 — SETOR — SALA CTA'));
 assert.ok(JSON.parse(calls[11].body).text.includes('Local: S.01 — SETOR — SALA CTA'));
 assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM qr_requests').get().n,3);
 // Com o flag antigo, os dois novos setores ainda são bloqueados.
 const cme={...payload,idempotency_key:'00000000-0000-4000-8000-000000000087',local_code:'S.02',items:['Papel toalha']};
 const preparo={...payload,idempotency_key:'00000000-0000-4000-8000-000000000088',local_code:'S.03',items:['limpeza']};
 assert.equal((await post(cme)).status,403);
 assert.equal((await post(preparo)).status,403);
 assert.equal(calls.length,12);
 env.HML_CLINIC_LIVE_ALLOWED_LOCAL='TODOS_13';
 for(const [novo,codigo,rotulo] of [[cme,'S.02','SETOR — SALA CME'],[preparo,'S.03','SETOR — SALA DE PREPARO']]){
  const offset=calls.length;
  const response=await post(novo);
  assert.equal(response.status,201);
  assert.equal((await response.json()).estado,'ABERTA');
  assert.equal(calls.length,offset+4);
  const bodyTicket=new URLSearchParams(calls[offset].body);
  assert.equal(bodyTicket.get('subject'),'Solicitação - Clínica Matriz - '+codigo+' — '+rotulo);
  assert.ok(bodyTicket.get('message').includes('Local: '+codigo+' — '+rotulo));
  assert.ok(JSON.parse(calls[offset+3].body).text.includes('Local: '+codigo+' — '+rotulo));
 }
 assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM qr_requests').get().n,5);
 // Falhas intermitentes na transferência: nenhuma segunda tentativa de POST.
 // A consulta GET /ticket/detail só autoriza seguir quando ticket, operador e departamento são idênticos.
 for(const [codigo,ultimosDigitos,modoTransfer,modoDetalhe,liberado] of [
  ['B.01','089','timeout','match',true],
  ['B.02','090','bad-json','match',true],
  ['B.04','091','http-error','match',true],
  ['B.05','092','timeout','wrong-operator',false],
  ['B.06','093','timeout','wrong-dept',false],
  ['B.07','094','timeout','wrong-ticket',false],
  ['B.08','095','empty','timeout',false],
  ['B.09','096','timeout','missing-operator',false]
 ]){
  transferMode=modoTransfer;detailMode=modoDetalhe;
  const request={...payload,idempotency_key:'00000000-0000-4000-8000-000000000'+ultimosDigitos,local_code:codigo,items:['limpeza']};
  const start=calls.length;
  const response=await post(request);
  assert.equal(response.status,liberado?201:503,codigo+' status');
  const trace=calls.slice(start);
  assert.equal(trace.filter(x=>x.url.endsWith('/ticket/new')).length,1,codigo+' create once');
  assert.equal(trace.filter(x=>x.url.endsWith('/ticket/transfer')).length,1,codigo+' transfer once');
  assert.equal(trace.filter(x=>x.url.includes('/ticket/detail?')).length,1,codigo+' read detail once');
  assert.equal(trace.filter(x=>x.url.endsWith('/ticket/reply/customer')).length,liberado?1:0,codigo+' link');
  assert.equal(trace.filter(x=>x.url.startsWith('https://chat.googleapis.com/')).length,liberado?1:0,codigo+' chat');
  assert.equal(trace.length,liberado?5:3,codigo+' total');
  const state=sql.prepare('SELECT state,ticket_id FROM qr_requests WHERE idempotency_key=?').get(request.idempotency_key);
  const stage=sql.prepare('SELECT stage FROM hml_clinic_live_dispatch WHERE request_key=?').get(request.idempotency_key);
  assert.equal(state.state,liberado?'ABERTA':'ENVIO_INCERTO',codigo+' DB state');
  assert.equal(stage.stage,liberado?'ATIVO':'TRANSFERENCIA_INCERTA',codigo+' dispatch stage');
  const again=await post(request);
  assert.equal(again.status,liberado?200:409,codigo+' anti-duplicate');
  assert.equal(calls.length,start+trace.length,codigo+' no repeat network');
 }
 assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM qr_requests').get().n,13);
 // A resposta do TomTicket pode chegar vazia/avariada APÓS registrar o link.
 // O fluxo só avança quando a resposta exata é encontrada, sem repetir o POST.
 transferMode='normal';detailMode='match';
 const cenariosResposta=[
  // [local, modo POST reply/customer, resultado da consulta, Chat, resultado final]
  ['B.01','timeout','confirmed','normal',true],
  ['B.02','bad-json','confirmed','normal',true],
  ['B.04','http-error','confirmed','normal',true],
  ['B.05','timeout','wrong-text','normal',true],
  ['B.06','timeout','wrong-sender','normal',true],
  ['B.07','timeout','wrong-ticket','normal',true],
  ['B.08','empty','unavailable','normal',true],
  ['B.09','normal','none','normal',true],
  ['B.10','timeout','none','error',false]
 ];
 for(let i=0;i<cenariosResposta.length;i++){
  const [codigo,modoResposta,modoConsulta,modoChat,liberado]=cenariosResposta[i];
  replyMode=modoResposta;replyDetailMode=modoConsulta;chatMode=modoChat;
  sql.prepare('DELETE FROM hml_clinic_live_rate WHERE location_id=?').run('CLI-MCE:'+codigo);
  const id='00000000-0000-4000-8000-'+String(97+i).padStart(12,'0');
  const request={...payload,idempotency_key:id,local_code:codigo,items:['Papel toalha']};
  const start=calls.length;
  const result=await post(request);
  assert.equal(result.status,liberado?201:503,codigo+' result');
  const response=await result.json();
  if(liberado&&modoResposta!=='normal'&&modoConsulta!=='confirmed')
   assert.ok(response.mensagem.includes('Chat'),codigo+' Chat fallback');
  const trace=calls.slice(start);
  const count=x=>trace.filter(c=>c.url.includes(x)).length;
  assert.equal(count('/ticket/new'),1,codigo+' create once');
  assert.equal(count('/ticket/transfer'),1,codigo+' transfer once');
  assert.equal(count('/ticket/reply/customer'),1,codigo+' reply once');
  assert.equal(count('/ticket/detail?'),modoResposta==='normal'?0:modoConsulta==='confirmed'?1:2,codigo+' detail reads');
  assert.equal(count('https://chat.googleapis.com/'),1,codigo+' Chat even when TomTicket reply fails');
  const state=sql.prepare('SELECT state FROM qr_requests WHERE idempotency_key=?').get(id)?.state;
  const stage=sql.prepare('SELECT stage FROM hml_clinic_live_dispatch WHERE request_key=?').get(id)?.stage;
  assert.equal(state,liberado?'ABERTA':'ENVIO_INCERTO',codigo+' state');
  assert.equal(stage,liberado?'ATIVO':'CHAT_INCERTO',codigo+' stage');
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM hml_real_completion_links WHERE request_key=?').get(id).n,1,codigo+' same link');
  const repeat=await post(request);
  assert.equal(repeat.status,liberado?200:409,codigo+' idempotent');
  assert.equal(calls.length,start+trace.length,codigo+' no repeated external calls');
 }
 // Cenários novos: já atribuído -> NÃO transferir; divergente -> transferir e reverificar.
 transferMode='normal';detailMode='match';replyMode='normal';chatMode='normal';
 const atribuicoes=[
  ['B.01','match','match','normal',true,0,0],
  ['B.02','wrong-operator','match','normal',true,1,1],
  ['B.03','wrong-dept','match','normal',true,1,1],
  ['B.04','wrong-operator','wrong-operator','normal',false,1,1],
  ['B.05','unavailable','match','normal',true,1,0],
  ['B.06','wrong-dept','match','timeout',true,1,1],
  ['B.07','wrong-dept','wrong-dept','timeout',false,1,1],
  ['B.08','bad-json','match','normal',true,1,0],
  ['B.09','wrong-ticket','match','normal',true,1,0]
 ];
 for(let i=0;i<atribuicoes.length;i++){
  const [codigo,antes,depois,transfer,ok,transferCount,afterReads]=atribuicoes[i];
  precheckMode=antes;detailMode=depois;transferMode=transfer;
  const id='00000000-0000-4000-8000-'+String(150+i).padStart(12,'0');
  sql.prepare('DELETE FROM hml_clinic_live_rate WHERE location_id=?').run('CLI-MCE:'+codigo);
  const start=calls.length, before=prechecks.length;
  const request={...payload,idempotency_key:id,local_code:codigo,items:['limpeza']};
  const response=await post(request);
  assert.equal(response.status,ok?201:503,codigo+' result');
  const trace=calls.slice(start),find=x=>trace.filter(c=>c.url.includes(x)).length;
  assert.equal(prechecks.length,before+1,codigo+' initial read once');
  assert.equal(prechecks.at(-1).ticket_id,
   sql.prepare('SELECT ticket_id FROM qr_requests WHERE idempotency_key=?').get(id).ticket_id,codigo+' correct ticket');
  assert.equal(find('/ticket/new'),1,codigo+' one create');
  assert.equal(find('/ticket/transfer'),transferCount,codigo+' unnecessary transfer skipped');
  assert.equal(find('/ticket/detail?'),afterReads,codigo+' post verification');
  assert.equal(find('/ticket/reply/customer'),ok?1:0,codigo+' link');
  assert.equal(find('https://chat.googleapis.com/'),ok?1:0,codigo+' notification');
  const state=sql.prepare('SELECT state FROM qr_requests WHERE idempotency_key=?').get(id)?.state;
  const stage=sql.prepare('SELECT stage FROM hml_clinic_live_dispatch WHERE request_key=?').get(id)?.stage;
  assert.equal(state,ok?'ABERTA':'ENVIO_INCERTO',codigo+' DB state');
  assert.equal(stage,ok?'ATIVO':'TRANSFERENCIA_INCERTA',codigo+' dispatch stage');
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM hml_real_completion_links WHERE request_key=?').get(id).n,ok?1:0,codigo+' links');
  const again=await post(request);
  assert.equal(again.status,ok?200:409,codigo+' idempotency');
  assert.equal(prechecks.length,before+1,codigo+' no duplicate verification');
  assert.equal(calls.length,start+trace.length,codigo+' no retry');
 }
 console.log('PASS: Clínica: atribuição prévia correta/divergente/inconclusiva, sem transferência redundante');
}finally{globalThis.fetch=old;sql.close();}
