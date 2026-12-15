// Apenas CLI-MCE, ambiente HML isolado. Abrir tickets reais exige
// HML_CLINIC_LIVE_ENABLED=SIM_APROVADO. Nenhum retry externo automático.
import catalogo from './catalogo-unidades.json' with {type:'json'};
import {formatarLocalChatClinica} from './rotulo-chat-clinica.mjs';
import {prepararSolicitacao} from './operacao-core.mjs';
const path='/hml/clinica/solicitar';
const reply=(b,s=200)=>new Response(JSON.stringify(b),{status:s,headers:{
 'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',
 'Referrer-Policy':'no-referrer','X-Robots-Tag':'noindex,nofollow'
}});
const ready=e=>['homologacao','clinica-producao'].includes(e.CLIGED_AMBIENTE)&&e.HML_CLINIC_LIVE_ENABLED==='SIM_APROVADO'&&
 e.HML_DB?.prepare&&e.HML_TOMTICKET_TOKEN&&e.HML_PILOT_CUSTOMER_ID&&
 e.HML_PILOT_DEPARTMENT_ID&&e.HML_PILOT_OPERATOR_ID&&e.HML_GOOGLE_CHAT_WEBHOOK_URL;
async function change(db,key,from,to,ticket=null){
 const r=await db.prepare("UPDATE hml_clinic_live_dispatch SET stage=?,ticket_id=COALESCE(?,ticket_id),updated_at=CURRENT_TIMESTAMP WHERE request_key=? AND stage=?")
  .bind(to,ticket,key,from).run();return r.meta?.changes>0;
}
async function external(env,route,body,formData=false){
 const headers={Authorization:'Bearer '+env.HML_TOMTICKET_TOKEN};
 if(!formData)headers['Content-Type']='application/x-www-form-urlencoded';
 const r=await fetch('https://api.tomticket.com/v2.0/ticket/'+route,
  {method:'POST',headers,body,redirect:'manual',signal:AbortSignal.timeout(12000)});
 const data=await r.json();
 return {ok:r.ok&&data.error!==true&&data.success!==false,data,httpStatus:r.status};
}
// Consulta de atribuição por IDs documentados pelo TomTicket, nunca pelo nome.
 // Se a API não der informação suficiente, não presumir atribuição.
async function consultarAtribuicaoNoTomTicket(env,ticketId){
 try{
  const url=new URL('https://api.tomticket.com/v2.0/ticket/detail');
  url.searchParams.set('ticket_id',ticketId);
  const r=await fetch(url.toString(),{
   method:'GET',
   headers:{Authorization:'Bearer '+env.HML_TOMTICKET_TOKEN,Accept:'application/json'},
   redirect:'manual',signal:AbortSignal.timeout(8000)
  });
  if(!r.ok)return 'INDETERMINADA';
  const result=await r.json();
  if(!result||result.error===true||result.success===false||!result.data||
     typeof result.data!=='object'||Array.isArray(result.data)||
     String(result.data.id||'')!==ticketId)return 'INDETERMINADA';
  const info=result.data;
  const operador=String(info.operator?.id||'');
  const departamento=String(info.department?.id||'');
  return operador===String(env.HML_PILOT_OPERATOR_ID)&&
   departamento===String(env.HML_PILOT_DEPARTMENT_ID)
    ?'CORRETA':'DIVERGENTE';
 }catch{return 'INDETERMINADA';}
}
// Consulta de leitura: só confirma a resposta quando o link exato estiver nas replies do chamado.
// Jamais publica o token nos logs ou reenvia uma resposta de resultado incerto.
async function confirmarLinkPublicado(env,ticketId,mensagem){
 try{
  const url=new URL('https://api.tomticket.com/v2.0/ticket/detail');
  url.searchParams.set('ticket_id',ticketId);
  const r=await fetch(url.toString(),{
   method:'GET',headers:{Authorization:'Bearer '+env.HML_TOMTICKET_TOKEN,Accept:'application/json'},
   redirect:'manual',signal:AbortSignal.timeout(5000)
  });
  if(!r.ok)return false;
  const result=await r.json();
  if(!result||result.error===true||result.success===false||
     String(result.data?.id||'')!==ticketId||!Array.isArray(result.data.replies))return false;
  const norm=x=>x.replace(/\r\n/g,'\n').trim();
  return result.data.replies.some(x=>x&&x.sender_type==='C'&&
   typeof x.message==='string'&&norm(x.message)===norm(mensagem));
 }catch{return false;}
}
async function hash(s){
 const b=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s)));
 return [...b].map(x=>x.toString(16).padStart(2,'0')).join('');
}
async function uncertain(env,key,from,stage,publicMessage){
 await change(env.HML_DB,key,from,stage).catch(()=>{});
 await env.HML_DB.prepare("UPDATE qr_requests SET state='ENVIO_INCERTO',updated_at=CURRENT_TIMESTAMP WHERE idempotency_key=? AND state='ENVIO_INICIADO'")
  .bind(key).run().catch(()=>{});
 return reply({sucesso:false,estado:'PENDENTE_VERIFICACAO',mensagem:publicMessage+
  ' Se sua solicitação já foi registrada, não tente abrir novamente; a equipe verificará.'},503);
}
export async function solicitarClinicaReal(request,env={}){
 if(new URL(request.url).pathname!==path||request.method!=='POST')
  return reply({sucesso:false,mensagem:'Método não permitido.'},405);
 if(!ready(env))return reply({sucesso:false,estado:'DESATIVADO',mensagem:'Solicitações reais ainda não liberadas.'},423);
 let pedido;
 try{
  const raw=await request.text();if(raw.length>2048)throw Error();
  pedido=await prepararSolicitacao(catalogo,JSON.parse(raw));
  if(pedido.unit_code!=='CLI-MCE')return reply({sucesso:false,mensagem:'Unidade não autorizada.'},403);
  // Liberação faseada: mesmo com integração ativa, só o local explicitamente autorizado pode abrir ticket.
  // TODOS_9/10/11 preservam as liberações anteriores; TODOS_13 acrescenta S.02 e S.03.
  const liberacaoGeral=env.CLIGED_AMBIENTE==='clinica-producao'&&(
   env.HML_CLINIC_LIVE_ALLOWED_LOCAL==='TODOS_13'||
   (env.HML_CLINIC_LIVE_ALLOWED_LOCAL==='TODOS_11'&&/^(?:B\.(?:0[1-9]|10)|S\.01)$/.test(pedido.local_code))||
   (env.HML_CLINIC_LIVE_ALLOWED_LOCAL==='TODOS_10'&&/^B\.(?:0[1-9]|10)$/.test(pedido.local_code))||
   (env.HML_CLINIC_LIVE_ALLOWED_LOCAL==='TODOS_9'&&/^B\.0[1-9]$/.test(pedido.local_code)));
  if(!liberacaoGeral&&env.HML_CLINIC_LIVE_ALLOWED_LOCAL!==pedido.local_code)
   return reply({sucesso:false,estado:'LOCAL_NAO_LIBERADO',mensagem:'Este ambiente ainda não foi liberado para chamados reais.'},403);
 }catch{return reply({sucesso:false,mensagem:'Local ou serviços inválidos.'},400);}
 const key=pedido.idempotency_key,db=env.HML_DB;
 try{
  const existing=await db.prepare('SELECT fingerprint,state,ticket_id FROM qr_requests WHERE idempotency_key=?').bind(key).first();
  if(existing) {
   if(existing.fingerprint!==pedido.fingerprint)
    return reply({sucesso:false,mensagem:'Identificador reutilizado com outros dados.'},409);
   if(existing.state!=='ABERTA'&&existing.state!=='CONCLUIDA')
    return reply({sucesso:false,duplicado:true,estado:existing.state,mensagem:'Solicitação pendente de verificação. Não reenvie.'},409);
   return reply({sucesso:true,duplicado:true,request_key:key,estado:existing.state,mensagem:'Solicitação já registrada. Não reenviar.'});
  }
  // Limite por ambiente: 1 nova solicitação por 60 s. UPSERT condicionado atômico.
  const now=Math.floor(Date.now()/1000);
  const limiter=await db.prepare("INSERT INTO hml_clinic_live_rate(location_id,last_sent_at) VALUES (?,?) ON CONFLICT(location_id) DO UPDATE SET last_sent_at=excluded.last_sent_at WHERE hml_clinic_live_rate.last_sent_at<=?")
   .bind(pedido.location_id,now,now-60).run();
  if(!(limiter.meta?.changes>0))return reply({sucesso:false,mensagem:'Aguarde um minuto para uma nova solicitação neste ambiente.'},429);
  const inserted=await db.prepare("INSERT OR IGNORE INTO qr_requests(idempotency_key,fingerprint,unit_code,local_code,location_id,items_json,state) VALUES (?,?,?,?,?,?,'RESERVADA')")
    .bind(key,pedido.fingerprint,pedido.unit_code,pedido.local_code,pedido.location_id,JSON.stringify(pedido.servicos)).run();
  if(!(inserted.meta?.changes>0))return reply({sucesso:false,mensagem:'Solicitação já registrada.'},409);
  const reserved=await db.prepare("INSERT OR IGNORE INTO hml_clinic_live_dispatch(request_key,stage) VALUES (?,'CRIANDO')").bind(key).run();
  if(!(reserved.meta?.changes>0))return reply({sucesso:false,mensagem:'Solicitação já reservada.'},409);
  await db.prepare("UPDATE qr_requests SET state='ENVIO_INICIADO' WHERE idempotency_key=? AND state='RESERVADA'").bind(key).run();
  let created;
  try{
   // Ajusta apenas assunto e descrição do TomTicket, sem mudar as regras da solicitação.
   const localTomTicket=formatarLocalChatClinica(pedido.local_code);
   const assuntoTomTicket='Solicitação - Clínica Matriz - '+localTomTicket;
   const mensagemTomTicket=pedido.mensagem
    .replace('Unidade: '+pedido.unit_name+' ('+pedido.unit_code+')','Unidade: Clínica CLIGED — Macaé')
    .replace('Local: '+pedido.local_name,'Local: '+localTomTicket);
   created=await external(env,'new',new URLSearchParams({
    customer_id:env.HML_PILOT_CUSTOMER_ID,customer_id_type:'E',
    department_id:env.HML_PILOT_DEPARTMENT_ID,category_id:pedido.categoria,
    subject:assuntoTomTicket,message:mensagemTomTicket,priority:pedido.prioridade
   }).toString());
  }catch{return uncertain(env,key,'CRIANDO','ENVIO_INCERTO','Não foi possível confirmar a criação do chamado.');}
  const ticket=created.data?.ticket_id||created.data?.id||created.data?.data?.ticket_id||created.data?.data?.id;
  if(!created.ok||!ticket)return uncertain(env,key,'CRIANDO','ENVIO_INCERTO','O TomTicket não confirmou a abertura.');
  const ticketId=String(ticket);
  await db.prepare('UPDATE qr_requests SET ticket_id=? WHERE idempotency_key=? AND state=?')
    .bind(ticketId,key,'ENVIO_INICIADO').run();
  if(!await change(db,key,'CRIANDO','CRIADO',ticketId))
   return reply({sucesso:false,estado:'PENDENTE_VERIFICACAO',mensagem:'Chamado criado; verificação administrativa necessária.'},503);
  await change(db,key,'CRIADO','VINCULANDO');
  // Primeiro verificar a atribuição atual: não transferir um chamado já atribuído.
  const atribuicaoInicial=await consultarAtribuicaoNoTomTicket(env,ticketId);
  let transferenciaConfirmada=atribuicaoInicial==='CORRETA';
  if(transferenciaConfirmada){
   console.info('CLINIC_ASSIGNMENT_ALREADY_CORRECT',{ticket_id:ticketId});
  }else{
   // Em caso de atribuição divergente ou resposta inconclusiva, manter o
   // procedimento antigo: no máximo UM POST de transferência.
   let confirmacaoDoPost=false;
   try{
    const form=new FormData();form.append('ticket_id',ticketId);form.append('operator_id',env.HML_PILOT_OPERATOR_ID);
    const transferred=await external(env,'transfer',form,true);
    const same=String(transferred.data?.message||'').toLowerCase().includes('same operator');
    confirmacaoDoPost=transferred.ok||same;
   }catch{
    // Timeout/JSON inválido: não repetir POST; consultar atribuição atual.
   }
   // Sempre reverificar se havia divergência; na resposta incerta, consultar
   // mesmo quando a checagem inicial estava indisponível.
   if(atribuicaoInicial==='DIVERGENTE'||!confirmacaoDoPost){
    const atribuicaoFinal=await consultarAtribuicaoNoTomTicket(env,ticketId);
    if(atribuicaoFinal==='CORRETA')transferenciaConfirmada=true;
    else if(atribuicaoFinal==='DIVERGENTE')transferenciaConfirmada=false;
    else transferenciaConfirmada=confirmacaoDoPost;
   }else transferenciaConfirmada=confirmacaoDoPost;
   if(!transferenciaConfirmada)
    console.warn('CLINIC_ASSIGNMENT_UNCONFIRMED',{ticket_id:ticketId,atribuicaoInicial});
  }
  if(!transferenciaConfirmada)
   return uncertain(env,key,'VINCULANDO','TRANSFERENCIA_INCERTA','Encaminhamento não confirmado.');
  await change(db,key,'VINCULANDO','VINCULADO');
  // Cria link bearer de conclusão: único, não expõe o segredo na listagem pública.
  const bytes=crypto.getRandomValues(new Uint8Array(32));
  const token=btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
  const base=env.CLIGED_AMBIENTE==='clinica-producao'?'https://cliged-qr-clinica.appgrupocliged.workers.dev':'https://cliged-qr-hml-isolado.appgrupocliged.workers.dev';
  const link=base+(env.CLIGED_AMBIENTE==='clinica-producao'?'/concluir':'/hml/atendimento-real')+'#chave='+token;
  await change(db,key,'VINCULADO','LINKANDO');
  try{
   const linkSaved=await db.prepare('INSERT OR IGNORE INTO hml_real_completion_links(token_hash,request_key,expires_at) VALUES (?,?,?)')
    .bind(await hash(token),key,Math.floor(Date.now()/1000)+30*24*3600).run();
   if(!(linkSaved.meta?.changes>0))return uncertain(env,key,'LINKANDO','LINK_INCERTO','Link de conclusão já reservado.');
  }catch{return uncertain(env,key,'LINKANDO','LINK_INCERTO','Não foi possível criar o link de conclusão.');}
  // TomTicket exige multipart/form-data em /v2.0/ticket/reply/customer.
  // Um resultado incerto deve ser VERIFICADO, jamais reenviado automaticamente.
  const mensagemConclusao='🔗 CONCLUIR SOLICITAÇÃO:\n\n'+link;
  const replyForm=new FormData();
  replyForm.append('ticket_id',ticketId);
  replyForm.append('message',mensagemConclusao);
  let linkConfirmado=false;
  try{
   const insertedLink=await external(env,'reply/customer',replyForm,true);
   linkConfirmado=insertedLink.ok;
   if(!linkConfirmado)console.warn('CLINIC_LINK_REPLY_UNCERTAIN',{
    ticket_id:ticketId,http_status:insertedLink.httpStatus,
    api_error:insertedLink.data?.error===true,api_success:insertedLink.data?.success===true
   });
  }catch(e){
   console.warn('CLINIC_LINK_REPLY_UNCERTAIN',{
    ticket_id:ticketId,error_type:e?.name||'unknown'
   });
  }
  if(!linkConfirmado){
   // Duas leituras curtas cobrem atraso de propagação do TomTicket sem repetir POST.
   for(let i=0;i<2&&!linkConfirmado;i++){
    if(i)await new Promise(resolve=>setTimeout(resolve,450));
    linkConfirmado=await confirmarLinkPublicado(env,ticketId,mensagemConclusao);
   }
   console.warn(linkConfirmado?'CLINIC_LINK_CONFIRMED_BY_DETAIL':'CLINIC_LINK_UNCONFIRMED',{ticket_id:ticketId});
  }
  // Contingência: se TomTicket não confirmar a resposta, o link já reservado
  // permanece único e pode ser entregue pelo Google Chat (sem repetir o POST).
  // O estado só vira ABERTA se o Chat confirmar o recebimento do link.
  const linkTomTicketPendente=!linkConfirmado;
  if(linkTomTicketPendente)
   console.warn('CLINIC_LINK_CHAT_FALLBACK',{ticket_id:ticketId});
  await change(db,key,'LINKANDO','LINKADO');
  await change(db,key,'LINKADO','CHAT_INICIADO');
  try{
   const hook=new URL(env.HML_GOOGLE_CHAT_WEBHOOK_URL);
   if(hook.hostname!=='chat.googleapis.com'||hook.protocol!=='https:')throw Error();
   const r=await fetch(hook.toString(),{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({text:'🚨 NOVA SOLICITAÇÃO — CLÍNICA MATRIZ\n\nUnidade: Clínica CLIGED — Macaé\nLocal: '+formatarLocalChatClinica(pedido.local_code)+
     '\nSolicitação: '+pedido.servicos.join(', ')+(env.CLIGED_AMBIENTE==='clinica-producao'?'':'\nChamado: '+ticketId)+'\nConcluir: '+link}),
    redirect:'manual',signal:AbortSignal.timeout(12000)});
   if(!r.ok)throw Error();
  }catch{return uncertain(env,key,'CHAT_INICIADO','CHAT_INCERTO','Chamado criado; notificação não confirmada.');}
  await change(db,key,'CHAT_INICIADO','ATIVO');
  await db.prepare("UPDATE qr_requests SET state='ABERTA',updated_at=CURRENT_TIMESTAMP WHERE idempotency_key=? AND state='ENVIO_INICIADO'").bind(key).run();
  return reply({sucesso:true,request_key:key,estado:'ABERTA',location_id:pedido.location_id,
    mensagem:linkTomTicketPendente
     ?'Solicitação registrada. A equipe recebeu o link pelo Chat; confirmação da resposta no TomTicket pendente.'
     :'Solicitação enviada. A equipe foi notificada.'},201);
 }catch{return reply({sucesso:false,estado:'PENDENTE_VERIFICACAO',
   mensagem:'Resultado não confirmado. Não envie novamente; a equipe verificará.'},503);}
}
