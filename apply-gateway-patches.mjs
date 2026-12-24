import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('.',import.meta.url));
const gateway=new URL('./node_modules/@srbhptl39/mcp-superassistant-proxy/dist/gateways/configToStreamableHttp.js',import.meta.url);
for (const [marker,patch] of [
  ["activeTools.get(msg.params?.requestId)?.abort()", 'mcp-superassistant-proxy-0.1.8.patch'],
  ['const officeOrigins', 'office-origin.patch'], ['Session not found', 'office-session.patch'],
  ['durableOfficeSessions', 'office-durable-session.patch']
]) {
  if (!readFileSync(gateway,'utf8').includes(marker))
    execFileSync('git',['apply','--whitespace=nowarn','patches/'+patch],{cwd:root,stdio:'inherit',windowsHide:true});
}
