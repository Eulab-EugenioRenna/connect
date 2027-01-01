// Servizio identità di prova: firma i token admin e risponde alle sole chiamate OIDC che API e runner fanno.
import http from 'node:http';
import {randomUUID} from 'node:crypto';
import {generateKeyPair,exportJWK,SignJWT} from 'jose';
import {ACTOR} from './shared.mjs';

const issuer='http://identity:8080/realms/eulab';
const {publicKey,privateKey}=await generateKeyPair('RS256');
const jwk={...await exportJWK(publicKey),kid:'e2e',alg:'RS256',use:'sig'};
const sign=(sub,roles)=>new SignJWT({realm_access:{roles},jti:randomUUID()}).setSubject(sub).setIssuer(issuer).setAudience('connect-api')
 .setProtectedHeader({alg:'RS256',kid:'e2e'}).setIssuedAt().setExpirationTime('1h').sign(privateKey);

http.createServer(async(req,res)=>{
 let body='';for await(const chunk of req)body+=chunk;
 const url=new URL(req.url,'http://identity');
 const json=(status,value)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};
 if(url.pathname==='/mint')return json(200,{token:await sign(ACTOR,['eulab-admin'])});
 if(url.pathname.endsWith('/certs'))return json(200,{keys:[jwk]});
 if(url.pathname.endsWith('/token/introspect')){
  try{const claims=JSON.parse(Buffer.from(new URLSearchParams(body).get('token').split('.')[1],'base64url'));return json(200,{active:true,sub:claims.sub,realm_access:claims.realm_access});}
  catch{return json(200,{active:false});}
 }
 if(url.pathname.endsWith('/token'))return json(200,{access_token:'e2e-service-token',expires_in:3600});
 // Il ruolo che Connect rilegge a ogni consegna degli abbonamenti.
 if(url.pathname===`/admin/realms/eulab/users/${ACTOR}/role-mappings/realm/composite`)return json(200,[{id:'eulab-admin',name:'eulab-admin'}]);
 const user=url.pathname.match(/\/admin\/realms\/eulab\/users\/([^/]+)$/)?.[1];
 if(user)return user===ACTOR?json(200,{id:ACTOR,username:'e2e-author',enabled:true}):json(404,{});
 json(404,{});
}).listen(8080);
