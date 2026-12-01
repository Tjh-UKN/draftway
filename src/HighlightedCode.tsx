import {memo} from 'react';
import highlight from 'highlight.js/lib/common';
import powershell from 'highlight.js/lib/languages/powershell';

highlight.registerLanguage('powershell', powershell);

export const HighlightedCode = memo(function HighlightedCode({source, language, className}: {
  source: string; language: string; className?: string;
}){
  if(source.length>24000||!highlight.getLanguage(language))return <code className={className}>{source}</code>;
  const result=highlight.highlight(source,{language,ignoreIllegals:true});
  return <code className={className} dangerouslySetInnerHTML={{__html:result.value}}/>;
});
