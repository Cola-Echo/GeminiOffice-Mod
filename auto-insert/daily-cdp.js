async function dailyExpectation(tabId,condition,guard) {
  const [doc,ref,extra]=String(condition?.ref || '').split('/');
  if (!doc || !ref || extra || ![condition.value,condition.text,condition.changed_from].some(v=>typeof v==='string'))
    throw Error('网页核验需要快照中指定的结果区和预期值');
  const timeout=condition.timeout_ms??3500;
  if(!Number.isInteger(timeout) || timeout<100 || timeout>6500) throw Error('网页核验等待范围无效');
  const until=Date.now()+timeout;
  do {
    await guard();
    const value=await toolPage(tabId,doc,{action:'result_value',ref,allow_text_change:true});
    if (value?.status==='needs_user_login') return value;
    const text=typeof value?.text==='string'?value.text:'';
    const actual=value?.value??(typeof value?.text==='string'?value.text:undefined);
    if ((condition.value===undefined || actual===condition.value) &&
        (condition.text===undefined || typeof value?.text==='string' && text.includes(condition.text)) &&
        (condition.changed_from===undefined || actual!=null && actual!==condition.changed_from)) return {ref:condition.ref,value:actual};
    await new Promise(r=>setTimeout(r,80));
  } while (Date.now()<until);
  throw Error('expectation_timeout：原操作的结果区尚未出现预期值');
}
