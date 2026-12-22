import {afterEach,expect,it,vi} from 'vitest';
import {captureReading,loadReading,positions,readingKey,saveReading,watchReading} from './reading-anchor';
import {clearSessionLocalState,draftKey,foldedKey} from './session-local-state';

function storage() {
  const store=new Map<string,string>();
  vi.stubGlobal('localStorage',{
    getItem:(key:string)=>store.get(key)??null,
    setItem:(key:string,value:string)=>store.set(key,value),
    removeItem:(key:string)=>store.delete(key),
  });
  return store;
}
afterEach(()=>{vi.unstubAllGlobals();positions.clear();});

it('saves the first row crossing the viewport, without storing transcript text or layout measurements',()=>{
  const store=storage();
  const row=(messageId:string,top:number,bottom:number)=>({
    dataset:{messageId},textContent:'private',parentElement:{getBoundingClientRect:()=>({top,bottom})},
  });
  const view={
    getBoundingClientRect:()=>({top:100,bottom:400}),
    querySelectorAll:()=>[row('before',-10,50),row('target',50,250),row('after',250,500)],
  } as unknown as HTMLElement;
  const anchor=captureReading(view,new Set(['target']));
  expect(anchor).toEqual({messageId:'target',inset:50,expanded:true});
  saveReading('s',anchor);
  expect(JSON.parse(store.get(readingKey('s'))!)).toEqual(anchor);
  expect(loadReading('s')).toEqual(anchor);
  saveReading('s');
  expect(loadReading('s')).toBeUndefined();
});

it('invalidates pending writes on deletion, excluding unrelated chats',()=>{
  const store=storage();
  for(const id of ['s','other']){
    store.set(draftKey(id),'draft');
    store.set(foldedKey(id),'[]');
    positions.set(id,{offset:42,sizes:[],expanded:new Set()});
    saveReading(id,{messageId:'a',inset:4});
  }
  const discarded=vi.fn();
  const stop=watchReading('s',discarded);
  clearSessionLocalState(['s']);
  expect(discarded).toHaveBeenCalledOnce();
  expect([...positions.keys()]).toEqual(['other']);
  expect([...store.keys()]).toEqual([draftKey('other'),foldedKey('other'),readingKey('other')]);
  stop();
  clearSessionLocalState(['s']);
  expect(discarded).toHaveBeenCalledOnce();
});

it('tolerates malformed coordinates and unavailable local storage',()=>{
  const store=storage();
  for(const invalid of ['not json','null','{}','{"messageId":"","inset":0}','{"messageId":"a","inset":"bad"}']){
    store.set(readingKey('s'),invalid);
    expect(loadReading('s')).toBeUndefined();
  }
  vi.stubGlobal('localStorage',undefined);
  expect(()=>saveReading('s',{messageId:'a',inset:0})).not.toThrow();
  expect(loadReading('s')).toBeUndefined();
  expect(()=>clearSessionLocalState(['s'])).not.toThrow();
});
