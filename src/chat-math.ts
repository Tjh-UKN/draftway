type Node={
  type:string;
  value?:string;
  children?:Node[];
  position?:{start:{offset?:number};end:{offset?:number}};
  data?:{hName:string};
};

// Work only on Markdown text nodes, never on links, code or HTML. Use source
// offsets to recover TeX escapes that Markdown has already consumed. A partial
// expression, an ambiguous currency pair or an unsupported span stays literal.
const equations=/(?<![\\$])(?:\$\$(?!\$)[^$]{1,4096}?\$\$|\$(?![\s$])[^$\n]{1,2048}?(?<![\s\\])\$(?![\d$])|\\\([^\n]{1,2048}?\\\)|\\\[[\s\S]{1,4096}?\\\])/g;
const unescapeMarkdown=(text:string)=>text.replace(/\\([!-/:-@\x5b-\x60{-~])/g,'$1');

export function remarkChatMath(){
  return (root:Node,file:{value:unknown})=>{
    const source=String(file.value);
    function visit(node:Node):Node[]{
      if(node.type==='text'&&node.value&&node.position){
        const raw=source.slice(node.position.start.offset,node.position.end.offset);
        if(!raw.includes('$')&&!raw.includes('\\(')&&!raw.includes('\\['))return [node];
        if(node.value!==raw&&node.value!==unescapeMarkdown(raw))return [node];
        const parts:Node[]=[];
        let offset=0;
        const addText=(text:string)=>{if(text)parts.push({type:'text',value:node.value===raw?text:unescapeMarkdown(text)});};
        for(const match of raw.matchAll(equations)){
          const value=match[0];
          if(/^\$[\d,.]+\$$/.test(value))continue;
          addText(raw.slice(offset,match.index));
          parts.push({type:'chatMath',value,data:{hName:'span'}});
          offset=match.index+value.length;
        }
        if(!offset)return [node];
        addText(raw.slice(offset));
        return parts;
      }
      if(node.children&&node.type!=='link'&&node.type!=='linkReference'){
        node.children=node.children.flatMap(visit);
      }
      return [node];
    }
    visit(root);
  };
}
