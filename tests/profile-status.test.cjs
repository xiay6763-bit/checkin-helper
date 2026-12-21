'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { watchProfileToday } = require('../app/profile-status.cjs');

const origin = 'https://profile.example', url = `${origin}/api/user/checkin`, nav = { frameId: 'main', loaderId: 'fresh' };
async function fixture() {
  let listener, reads = 0, checked = false;
  const observer = await watchProfileToday({
    onProtocolEvent(fn) { listener = fn; return () => { listener = null; }; },
    async call(method) {
      if (method === 'Network.enable') return {};
      assert.equal(method, 'Network.getResponseBody'); reads++;
      return { body: JSON.stringify({success:true, data:{enabled:true,stats:{checked_in_today:checked}}}) };
    },
  }, origin, 7);
  return { observer, get reads() {return reads;}, get stopped() {return listener === null;},
    async emit({ request = {}, response = {}, documentURL = `${origin}/profile`, cached = false, redirect = false, value = false } = {}) {
      checked = value;
      await listener('Network.requestWillBeSent', { ...nav, requestId:'1', documentURL, type:'Fetch',
        request:{method:'GET',url,headers:{'New-Api-User':'7'},...request}, ...(redirect ? {redirectResponse:{}} : {}) });
      if (cached) await listener('Network.requestServedFromCache',{requestId:'1'});
      await listener('Network.responseReceived',{requestId:'1',response:{url,status:200,mimeType:'application/json',...response}});
      await listener('Network.loadingFinished',{requestId:'1'});
    } };
}

test('profile status belongs to one fresh document, is boolean, never survives detach', async () => {
  const h = await fixture(); await h.emit();
  assert.equal(h.observer.read(nav), false);
  assert.equal(h.observer.read({...nav,loaderId:'old'}), undefined);
  assert.equal(h.observer.read({...nav,frameId:'iframe'}), undefined);
  await h.emit({value:true}); assert.equal(h.observer.read(nav),true);
  await h.emit({value:'false'}); assert.equal(h.observer.read(nav),undefined);
  h.observer.close(); assert.equal(h.stopped,true); assert.equal(h.observer.read(nav),undefined);
});

test('cache, redirects, foreign documents, other identities and unrelated requests never authorize another click', async () => {
  for (const input of [ {cached:true},{redirect:true},{response:{fromDiskCache:true}},{response:{fromServiceWorker:true}},
    {response:{status:304}},{response:{mimeType:'text/html'}},{request:{method:'POST'}},
    {request:{url:'https://other.example/api/user/checkin'}},{request:{url:`${url}?month=2000-01`}},
    {documentURL:`${origin}/login`},{request:{headers:{'New-Api-User':'8'}}} ]) {
    const h = await fixture(); await h.emit(input);
    assert.equal(h.observer.read(nav),undefined,JSON.stringify(input)); assert.equal(h.reads,0); h.observer.close();
  }
});
