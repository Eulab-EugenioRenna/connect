// Finto modello compatibile OpenAI, per provare il nodo usato come strumento da un agente AI di n8n.
// Alla prima richiesta chiama il primo strumento che riceve; quando arriva l'esito lo ripete come risposta.
import {createServer} from 'node:http';

createServer((req,res)=>{
 let raw='';
 req.on('data',chunk=>{raw+=chunk;});
 req.on('end',()=>{
  const json=body=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(body));};
  if(req.method==='GET')return json({object:'list',data:[{id:'finto',object:'model'}]});
  const input=JSON.parse(raw||'{}'),messages=input.messages??[],last=messages.at(-1);
  const tool=input.tools?.[0]?.function?.name;
  const message=last?.role==='tool'||!tool
   ?{role:'assistant',content:'ESITO '+(typeof last?.content==='string'?last.content:JSON.stringify(last?.content))}
   :{role:'assistant',content:null,tool_calls:[{id:'call_1',type:'function',function:{name:tool,arguments:'{}'}}]};
  const finish=message.tool_calls?'tool_calls':'stop';
  const common={id:'chatcmpl-finto',created:0,model:'finto'},usage={prompt_tokens:1,completion_tokens:1,total_tokens:2};
  if(!input.stream)return json({...common,object:'chat.completion',choices:[{index:0,message,finish_reason:finish}],usage});
  const delta={...message,...message.tool_calls?{tool_calls:message.tool_calls.map((c,index)=>({index,...c}))}:{}};
  res.writeHead(200,{'content-type':'text/event-stream'});
  for(const choices of [[{index:0,delta,finish_reason:null}],[{index:0,delta:{},finish_reason:finish}]])res.write(`data: ${JSON.stringify({...common,object:'chat.completion.chunk',choices})}\n\n`);
  res.end('data: [DONE]\n\n');
 });
}).listen(4100,'0.0.0.0');
