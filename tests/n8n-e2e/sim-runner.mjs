// Precaricato nel runner vero: cambia solo l'import del provider WhatsApp fatto da `main.js`.
import {registerHooks} from 'node:module';
const fake=new URL('./fake-openwa.mjs',import.meta.url).href;
registerHooks({resolve(specifier,context,next){
 if(specifier==='./openwa.js'&&context.parentURL?.endsWith('/dist/server/apps/runner/src/main.js'))return {url:fake,shortCircuit:true};
 return next(specifier,context);
}});
