// Public schemas from the local MCP tools/list catalogue. Regenerate with qa/schema-fingerprints.mjs.
const geminiOfficeSchemaHashes=Object.freeze({
  "office.tool_help": "47201c0fcf4d29962c2cc5686fa32060d712af3861fc2ba7badebb98510cc815",
  "office.files": "e99bb3cec04381493e404c9093484ba1537327fda5cd792852088ec2e1358de1",
  "office.web_fetch": "e39f7b443c154feb948bf1cf3283395d8195de006a85b1d62cc4e2fa22a62d7c",
  "office.exec_pty": "9c84684da97ae4d5e85feac33eab1bad14640a398b6f2976b0c31f50a6e7fb87",
  "office.write_stdin": "6898743833800e157a4a6625eaf51daaaa713e33a976f29f5aabf611321f3582",
  "office.apply_patch": "47cf469924c4f7d7cb91f25c9b967b929c95b50d9f7b1522cdacf6060bf8c6d4",
  "office.plan": "96fd7c09cf3a381f37fa17cb021df142d08a6faec65507103bbe4e1c959c4c75",
  "office.wait": "fa62715f496076b44d40342894a914b83730a98be36feebf69fe4dcfcef973dd",
  "office.swarm": "4044c29122828d50c01fb3ed708e8d98c25b42fcf707d917bd3b3a01fd20c8e5",
  "office.read_spill": "0746a923a84b9c4762e9bdc917d401178ad4f046697e9dc07eec12fb8a55707a",
  "office.query": "85a3434a7023506f6e2b53faeeffe4d7b7c7aff2e8bab204f1e6fc2a6966ffc1",
  "office.code_exec": "c1ccb01c5e92ca7fba2f6c2fc0987f460924a9de21b7eb977f4184c0813777dd",
  "office.python_script": "41e348c785b7a0748b47cabc4d783ba97111f7fe45c35013cfcf76d2fac425a6",
  "office.browser": "33312cfb15b05a3fd6514e9c1d04f01704216909c3c2fcb401ed71ccc256d890",
  "office.git": "5d16a4fd5c058463ef299e86b0b56fabd0be314ed906f054f9ac7b2c373dd1f0",
  "office.code_context": "2bb6386fdf9c66f4e3bbe2ea96ca9c004fb78728a68f03bca4c4c44ae6664865",
  "office.code_patch": "991ee9141b4691e6193d75de2e81fc2d2f97932cfc0fcb0d2a7323f205fec223",
  "office.code_check": "eb7c84a770f01ec9e6ef28a51d04e70dbadb95dc22650c848d53fbab57681cc3",
  "office.batch": "9ed2b9c913f542f63cd0ea189226e6fdd49c4a8d980a56d0f22e729e94aed2b0",
  "office.publish": "96400a13f9a6b93fc89380c8a4b4e72b79622be3d245069185b4101491f2f942",
  "office.browser_workflow": "caed35c8e2835368ddd21da08faa8d79374114dfa8de7c66f4a9664ad337b432",
  "office.project_context": "41e4075de7386401d29fa5fc534f112998ca41f96611ade5400c3eff65599453",
  "office.recent_files": "bba5600d4dddcbc8baf34af98c7ff7c5638b9d9d22e386ec67da8121f601ea4b",
  "office.inspect": "3e527d646a93bb583f880990197383909d6a38be60ed6cc635adfd4de83fbb1f",
  "office.inspect_many": "d00e22b9e669406f1612d4aad7a7230d4a44134f41863acffa4d631390e63ce4",
  "office.lookup_records": "8c503466d55285e3ad399d794a643f6bb822eb7c71ca4a932f9a30cfa7c2bf01",
  "office.deliver": "f85672e6cc4ba16bc7e14c07d78a3d65dc1e74d7f25ac452585ba3073fd2fdf2",
  "office.fill_template": "9ecb8e5c879fca521b7bc5456cc0298dad00bd2095af45273c0b876908b26a9a",
  "office.checkpoint": "75b2a260722a441d97cac2dcc15e0c2c5c9eac8f2c3ebc9f968733c8fb60e630",
  "office.status": "726871bc8b3ea8830d208741007dce82bc6c797d2c10440adb9643f2de6d4314",
  "office.open_output": "99c28f34f262e6b72ba31b6256bc206791e08b2c8e2b18eb8bc22b483fbb67f9",
  "office.verify": "0c4ea1684152bbf671a065574e722cf6ac81db809af8c0ae7da4a728b0ad96ca",
  "office.runtime_status": "a868af3b467c9bcd71c321b43c09e3fd4692f11c8d4058f99f96cc6e9b0fafd0",
  "windows.App": "c95dc594754a689df13049dcdd6c2478f101881dd510bc485e9d94d77033fa6b",
  "windows.Window": "06ac783189f2b645163d4883351704ce7060475b77e85c0ec38e29df69ce3483",
  "windows.ControlStatus": "a3ddac67f0a3130a63f14f7c138931dfcf76a0e08c7f9bbfa2375206cb0f00f8",
  "windows.Screen": "d8df62b823bc4f8a52f8d70132df09d96656aec610f12a95f80109130df72dbc",
  "windows.Clipboard": "436c18b49d879b973eecd0394ccbdc3d77572ab1d5c950a07b89e1491ea9afe9",
  "desktop-commander.read_file": "6b818563153e5ce5083afa4e50000497706ea906d6f403913909a977cdc9f0cf",
  "desktop-commander.read_multiple_files": "ee0b7b9c7aac6a2463b2afeb55146ab7abf8bb1c91e5d4cd5cfda873c49633de",
  "desktop-commander.write_file": "23f41b7882b5086581719450b0ccf29dfe39c3032dbcf4f6e4bb2570c27929e9"
});
async function geminiOfficeLocalSchema(block) {
  let list;
  try {list=JSON.parse(block.slice(block.indexOf('>')+1,block.lastIndexOf('</function_result>')));} catch {return false;}
  if (!Array.isArray(list) || !list.length || list.length>Object.keys(geminiOfficeSchemaHashes).length || block.length>262144) return false;
  const ordered=v=>Array.isArray(v)?v.map(ordered):v && typeof v==='object'?
    Object.fromEntries(Object.keys(v).sort().map(k=>[k,ordered(v[k])])):v;
  for(const item of list) {
    if(!item || !Object.hasOwn(geminiOfficeSchemaHashes,item.name)) return false;
    const bytes=new TextEncoder().encode(JSON.stringify(ordered(item)));
    const sum=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
    if(Array.from(sum,b=>b.toString(16).padStart(2,'0')).join('')!==geminiOfficeSchemaHashes[item.name]) return false;
  }
  return true;
}
