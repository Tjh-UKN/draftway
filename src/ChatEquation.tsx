import {memo} from 'react';
import {renderToString} from 'katex';
import 'katex/dist/katex.min.css';

// Keep KaTeX and its fonts out of the initial conversation bundle. The original
// delimiters remain available to copy/search, even for incomplete streamed TeX.
export default memo(function ChatEquation({source}:{source:string}){
  const display=source.startsWith('$$')||source.startsWith('\\[');
  const delimiter=source.startsWith('$')&&!display?1:2;
  const expression=source.slice(delimiter,-delimiter);
  try {
    const html=renderToString(expression,{
      displayMode:display,output:'html',trust:false,throwOnError:true,
      maxExpand:200,maxSize:12,strict:'ignore',
    });
    return <span className={display?'chat-math display':'chat-math'} role="math"
      aria-label={expression} title={source} dangerouslySetInnerHTML={{__html:html}}/>;
  } catch {
    return <>{source}</>;
  }
});
