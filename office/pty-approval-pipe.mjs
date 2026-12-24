import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

export const APPROVAL_SOCKET_TIMEOUT_MS=92_000;

// Only ticket IDs cross this channel. The owning Python worker rechecks the saved user decision.
export function listenForPtyApproval(owner, resume, options={}) {
  if (typeof owner !== 'string' || !/^[a-f0-9]{64}$/.test(owner)) {
    throw new Error('终端审批通道身份令牌无效');
  }
  const socketTimeoutMs=Number.isFinite(options?.timeoutMs) && options.timeoutMs>0
    ? Math.min(APPROVAL_SOCKET_TIMEOUT_MS,Math.round(options.timeoutMs))
    : APPROVAL_SOCKET_TIMEOUT_MS;
  const address=process.platform==='win32'?'\\\\.\\pipe\\GeminiOfficePty-'+owner:join(tmpdir(),'go-pty-'+owner.slice(0,32)+'.sock');
  const sockets=new Set();
  const server=createServer(socket=>{
    sockets.add(socket);
    let ac=null;
    let replied=false;
    const cancelPending=reason=>{
      if(!replied && ac && !ac.signal.aborted) ac.abort(reason);
    };
    socket.once('close',()=>{
      sockets.delete(socket);
      cancelPending(new Error('终端审批通道已断开'));
    });
    socket.on('error',()=>{
      cancelPending(new Error('终端审批通道错误'));
      socket.destroy();
    });
    socket.setTimeout(5000,()=>{
      cancelPending(Object.assign(new Error('终端审批通道超时'),{code:'ETIMEDOUT'}));
      socket.destroy();
    });
    let bytes=Buffer.alloc(0);
    function receive(part) {
      if(bytes.length+part.length>516){socket.destroy();return;}
      bytes=Buffer.concat([bytes,part]);
      if(bytes.length<4)return;
      const length=bytes.readUInt32LE(0);
      if(length<1 || length>512 || bytes.length>length+4){socket.destroy();return;}
      if(bytes.length<length+4)return;
      socket.off('data',receive);
      socket.setTimeout(socketTimeoutMs);
      let ticket;
      try {ticket=JSON.parse(bytes.subarray(4).toString('utf8'));}catch{socket.destroy();return;}
      const keys=Object.keys(ticket||{});
      if(keys.length!==1 || !['review_id','approval_id'].includes(keys[0]) || typeof ticket[keys[0]]!=='string' ||
        !/^[a-f0-9]{64}$/.test(ticket[keys[0]])){socket.destroy();return;}
      function send(value){
        replied=true;
        if(socket.destroyed)return;
        const body=Buffer.from(JSON.stringify(value));
        if(body.length>4*1024*1024){socket.destroy();return;}
        const header=Buffer.alloc(4);header.writeUInt32LE(body.length);
        socket.end(Buffer.concat([header,body]));
      }
      ac=new AbortController();
      Promise.resolve().then(()=>resume(ticket,ac.signal)).then(send,error=>send({ok:false,phase:'needs_review',error:String(error.message||error)}))
        .catch(()=>socket.destroy());
    }
    socket.on('data',receive);
  });
  server.maxConnections=4;
  const ready=new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen({path:address,readableAll:false,writableAll:false},resolve);
  });
  server.unref();
  return {ready,close(){
    for(const socket of sockets)socket.destroy();
    server.close();
  }};
}
