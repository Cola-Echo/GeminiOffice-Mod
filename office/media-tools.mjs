const str={type:'string'}, bool={type:'boolean'}, integer={type:'integer'};
const region={type:'array',minItems:4,maxItems:4,items:integer,description:'[左,上,右,下]'};
const base={project_root:str,save_path:{type:'string',description:'PNG 路径、desktop:文件名.png、目录或 auto'},
  return_image:bool,request_id:{type:'string',maxLength:80},expected_sequence:{type:'integer',minimum:0}};
export const mediaTools=[
  {name:'Screen',description:'截屏 / 截图 / 全屏 / 当前窗口 / 区域 / 保存图片 / 写入剪贴板。返回干净 PNG 的尺寸与独立回读 SHA-256。',
    inputSchema:{type:'object',additionalProperties:false,properties:{...base,
      scope:{enum:['full','monitor','active_window','window','region'],type:'string'},all_monitors:bool,monitor_index:integer,
      hwnd:integer,match:str,region,region_1000:region,annotate:bool,copy_to_clipboard:bool,
      resolution:{enum:['fast','standard','detail'],type:'string'},high_res:bool,format:{enum:['webp','png'],type:'string'}}}},
  {name:'Clipboard',description:'读写文字、HTML、RTF、文件路径和图片，可同时写入多种格式、分页读取或恢复原内容。传 expected_sequence 保护用户的新复制。',
    inputSchema:{type:'object',additionalProperties:false,required:['action'],properties:{...base,
      action:{enum:['read','write','restore'],type:'string'},ocr:bool,text:str,
      html:{type:'string',maxLength:500000,description:'HTML 片段，可与 text 同时写入'},
      rtf:{type:'string',maxLength:500000,description:'完整 RTF 文档，可与其他格式同时写入'},
      format_field:{type:'string',enum:['text','html','rtf','files_clipboard'],description:'仅读取所选字段的 offset/limit 页'},
      file_paths:{type:'array',minItems:1,maxItems:256,items:{type:'string',minLength:1,maxLength:4096},description:'已授权的本机路径，自主模式也支持普通目录和经核验的硬链接'},
      image_path:str,offset:integer,limit:integer,
      equals_text:{type:'string',maxLength:4000,description:'仅读取本机比较结果，回执不含实际剪贴板内容'}}}}
];
