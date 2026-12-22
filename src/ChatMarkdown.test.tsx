import {renderToStaticMarkup} from 'react-dom/server';
import {describe,it,expect} from 'vitest';
import MarkdownView from './MarkdownView';
import ChatEquation from './ChatEquation';

const render=(value:string,searchCurrent=false)=>renderToStaticMarkup(<MarkdownView value={value} codeActions searchCurrent={searchCurrent}/>);

describe('chat reply rendering',()=>{
  it('keeps short code highlighted and folds only long blocks, revealing matching text for search',()=>{
    const short=render('```js\nconst ok = true\n```');
    expect(short).toContain('hljs-keyword');
    expect(short).toContain('自动换行');
    expect(short).toContain('复制代码');
    expect(short).not.toContain('展开全部代码');
    const markdown='```text\n'+('line\n'.repeat(50))+'last unique line\n```';
    expect(render(markdown)).toContain('展开剩余 41 行');
    expect(render(markdown)).not.toContain('last unique line');
    expect(render(markdown,true)).toContain('last unique line');
    expect(render(markdown,true)).toContain('data-wrap="true"');
  });

  it('leaves non-chat tables untouched and adds keyboard scrolling and copy in chat',()=>{
    const value='| 列 | B |\n|---|---|\n| 1 | 2 |';
    expect(render(value)).toContain('复制表格');
    expect(render(value)).toContain('aria-label="表格内容"');
    expect(renderToStaticMarkup(<MarkdownView value={value}/>)).not.toContain('复制表格');
  });

  it('keeps exact TeX available for search and skips code, currency and incomplete streams',()=>{
    const formula=String.raw`\[\begin{matrix}1 \\ 2\end{matrix}\]`;
    const latex=render('前 $x_i$ 和 '+formula+' 后',true);
    expect(latex).toContain('<span>$x_i$</span>');
    expect(latex).toContain('<span>'+formula+'</span>');
    expect(render('$$\nx^2\n$$')).toContain('<span>$$\nx^2\n$$</span>');
    expect(render('价格 $12 到 $30，`$PATH$`，$x')).not.toContain('<span>');
    expect(render('\\$x$')).not.toContain('<span>');
  });

  it('renders math locally with untrusted commands and parse failures kept inert',()=>{
    expect(renderToStaticMarkup(<ChatEquation source="$x^2$"/>)).toContain('class="katex"');
    expect(renderToStaticMarkup(<ChatEquation source={String.raw`$\href{https://example.org}{link}$`}/>)).not.toContain('href="');
    expect(renderToStaticMarkup(<ChatEquation source="$x^{<img>$"/>)).toContain('&lt;img&gt;');
  });
});
