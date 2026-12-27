const net=require('node:net'),tls=require('node:tls'),http=require('node:http'),https=require('node:https'),dns=require('node:dns'),dgram=require('node:dgram'),http2=require('node:http2');
const deny=()=>{throw Object.assign(new Error('diagnostic offline guard: network disabled'),{code:'R1A_NETWORK_DENIED'})}
for(const mod of [net,tls,http,https,http2,dgram,dns,dns.promises]) for(const k of ['connect','createConnection','createServer','request','get','createSocket','resolve','lookup','resolve4','resolve6','reverse']) if(typeof mod[k]==='function') mod[k]=deny;
net.Socket.prototype.connect=deny; net.Server.prototype.listen=deny;
globalThis.fetch=deny; globalThis.WebSocket=class{constructor(){deny()}};
require('node:module').syncBuiltinESMExports();
