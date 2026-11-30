import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveStoreganiseWakeIds } from '../lib/storeganise/delivery-events';

const invoiceId='100000000000000000000001', owner='200000000000000000000001';
const rentalId='300000000000000000000001', jobId='400000000000000000000001';
const unitId='500000000000000000000001', siteId='600000000000000000000001';

test('invoice events resolve the same move-in job before Pay has an invoice binding', async t => {
  const previous={url:process.env.STOREGANISE_API_URL,key:process.env.STOREGANISE_API_KEY};
  process.env.STOREGANISE_API_URL='https://events-fixture.storeganise.com/api/v1/admin';
  process.env.STOREGANISE_API_KEY='fixture-only';
  t.after(()=>{
    if(previous.url===undefined)delete process.env.STOREGANISE_API_URL;else process.env.STOREGANISE_API_URL=previous.url;
    if(previous.key===undefined)delete process.env.STOREGANISE_API_KEY;else process.env.STOREGANISE_API_KEY=previous.key;
  });
  let foreignOwner=false,service=false;
  const calls:string[]=[];
  t.mock.method(globalThis,'fetch',async(input:string|URL|Request,init?:RequestInit)=>{
    const url=new URL(String(input));assert.equal(url.origin,'https://events-fixture.storeganise.com');
    assert.equal(init?.method,'GET');calls.push(url.pathname);
    if(url.pathname.endsWith('/invoices/'+invoiceId))return Response.json({id:invoiceId,owner:{id:owner},siteId,state:'sent',
      unitRentalId:service?null:rentalId,balance:199,total:199,currency:'USD',payments:[]});
    assert.ok(url.pathname.endsWith('/unit-rentals/'+rentalId));
    return Response.json({id:rentalId,ownerId:foreignOwner?'900000000000000000000001':owner,siteId,unitId,state:'reserved',moveInJobId:jobId});
  });
  for(const event of ['invoice.updated','invoice.state.updated','invoice.payments.updated','unitRental.invoice.created']){
    assert.deepEqual(await resolveStoreganiseWakeIds(event,{invoiceId}),{invoiceId,unitRentalId:rentalId,jobId,unitId});
  }
  const count=calls.length;
  assert.deepEqual(await resolveStoreganiseWakeIds('invoice.deleted',{invoiceId}),{invoiceId});
  assert.equal(calls.length,count,'Deletion never reads a removed record');
  service=true;
  assert.deepEqual(await resolveStoreganiseWakeIds('invoice.updated',{invoiceId}),{invoiceId});
  service=false;foreignOwner=true;
  await assert.rejects(resolveStoreganiseWakeIds('invoice.updated',{invoiceId}),/STOREGANISE_IDENTITY_MISMATCH/);
  foreignOwner=false;
  await assert.rejects(resolveStoreganiseWakeIds('invoice.updated',{invoiceId,jobId:'700000000000000000000001'}),/STOREGANISE_IDENTITY_MISMATCH/);
});
