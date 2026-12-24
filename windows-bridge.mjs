import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {CallToolRequestSchema,ListToolsRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {appTool,controlTool} from './cua-v2/app-service.mjs';
import {callExecutor} from './cua-v2/executor-client.mjs';
import {callWindow,windowTool,closeWindowWorker,compactObservation} from './office/window-rpc.mjs';
import {columnarObservation} from './office/window-schema.mjs';
import {withImageEnvelopes} from './image-wire.mjs';
import {mediaTools} from './office/media-tools.mjs';

const server=new Server({name:'Gemini Windows desktop',version:'2.0.0'},{capabilities:{tools:{}}});
server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[appTool,windowTool,controlTool,...mediaTools]}));
server.setRequestHandler(CallToolRequestSchema,async({params},extra)=>{
  const args=params.arguments || {};
  if(params.name==='Window') return callWindow(args,extra.signal);
  try {
    const isMedia=mediaTools.some(t=>t.name===params.name);
    if(!isMedia && !['App','ControlStatus'].includes(params.name)) throw Error('未知桌面工具');
    const result=isMedia?await callExecutor('media',{...args,tool:params.name},extra.signal):
      await callExecutor(params.name==='App'?'application':'control',args,extra.signal);
    const {_image,_images,...record}=result;
    const images=Array.isArray(_images)?_images:(_image?[_image]:[]);
    if(record.snapshot) {
      compactObservation(record,images[0],'snapshot');
      columnarObservation(record);
    }
    const content=[{type:'text',text:JSON.stringify(record)},...images.map(image=>({type:'image',...image}))];
    return withImageEnvelopes({isError:!!result.error || result.ok===false,content});
  } catch(error) {return {isError:true,content:[{type:'text',text:error.message}]};}
});
server.onclose=()=>{closeWindowWorker();};
process.stdin.once('end',()=>void server.close().catch(()=>{}));
await server.connect(new StdioServerTransport());
