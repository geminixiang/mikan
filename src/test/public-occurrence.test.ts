import {expect,test,vi} from 'vitest';
import {connectPublicListener} from '../adapters/public-occurrence.js';
import {bindPublicRun} from '../runtime/public-occurrence.js';
import type {PublicOccurrence,PublicInput} from '../adapters/public-occurrence.js';
import type {MessagingBot,ConversationResponder,RunSessionOptions} from '../runtime/types.js';

function fixture(){
 const dispatched:RunSessionOptions[]=[];const handles:PublicOccurrence[]=[];
 const bot={getMessagingInfo:()=>({name:'slack',channels:[],users:[],formattingGuide:''})} as unknown as MessagingBot;
 const bind=connectPublicListener('slack',source=>bindPublicRun(handle=>{handles.push(handle);return source.lookup(handle);},async turn=>{dispatched.push(turn);}));
 const receipt=(office:string,thread:string)=>{
  const input:PublicInput={conversation:office,thread,occurrence:'9',actor:'actor-'+office,text:office,kind:'shared',type:'message',materialize:async()=>[],responder:{respond:vi.fn()} as unknown as ConversationResponder,bot};
  return bind(input);
 };return {receipt,dispatched,handles};
}
test('a queued public occurrence rejects forged, retained, and cross-office handles',async()=>{
 const {receipt,handles,dispatched}=fixture();const first=receipt('C1','1'),second=receipt('C2','2');
 for(const extra of [{},handles[0],handles[1]])await Reflect.apply(first,undefined,[extra]);
 expect(dispatched).toEqual([]);await second();await first();await second();expect(dispatched.map(x=>[x.event.address.conversationId,x.context.message.userId,x.context.message.text])).toEqual([['C2','actor-C2','C2'],['C1','actor-C1','C1']]);
});
test('Run derives the session and request from the receipt; queue cannot substitute them',async()=>{
 const {receipt,dispatched}=fixture();const first=receipt('C1','1'),second=receipt('C1','2');await Reflect.apply(first,undefined,[{sessionKey:'C1:2',requestId:'forged'}]);expect(dispatched).toEqual([]);await first();await second();expect(dispatched.map(x=>x.context.message.sessionKey)).toEqual(['C1:1','C1:2']);expect(dispatched[0]?.context.message.requestId).toBeTruthy();expect(dispatched[0]?.context.message.personal).toBeUndefined();
});
