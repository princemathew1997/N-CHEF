import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { build } from 'esbuild';

let mf, db;
const origin = 'http://localhost';
const adminPassword = 'test-admin-password-2026';
const userPassword = 'test-outlet-password-2026';
const testReleaseCommit = 'a'.repeat(40);
let adminCookie, adminId, chefCookie, supervisorCookie, chefId, supervisorId, purchaserCookie;
const tabSessions = new Map();
const authHeaders = cookie => ({ Cookie: cookie, 'X-NCHEF-Tab-Session': tabSessions.get(cookie) });
async function request(path, method = 'GET', input, cookie = adminCookie, clientRelease = testReleaseCommit) {
    const res = await mf.dispatchFetch(origin + '/api/' + path, { method, headers: { Origin: origin, 'Content-Type': 'application/json', ...(cookie ? authHeaders(cookie) : {}), ...(clientRelease ? {'X-NCHEF-Client-Release':clientRelease} : {}) }, body: input ? JSON.stringify(input) : undefined });
    const result = { status: res.status, data: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] };
    if (result.cookie && result.data.tabSession) tabSessions.set(result.cookie, result.data.tabSession);
    return result;
}
async function save(changes, cookie = adminCookie, revision) {
    if (revision === undefined) revision = (await request('state', 'GET', undefined, cookie)).data.revision;
    return request('changes', 'POST', { revision, operationId: crypto.randomUUID(), changes }, cookie);
}
before(async () => {
    const bundle = await build({ entryPoints: ['worker/index.mjs'], bundle: true, format: 'esm', platform: 'browser', write: false });
    mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-10-14', d1Databases: ['DB'], bindings: { SETUP_TOKEN: 'test-setup-token', NCHEF_RELEASE_COMMIT:testReleaseCommit, NCHEF_RELEASE_VERSION:'1.0.0' } }));
    db = await mf.getD1Database('DB');
    for (const file of readdirSync('migrations').filter(f => f.endsWith('.sql')).sort()) {
        const sql = readFileSync('migrations/' + file, 'utf8');
        // SQLite's parser handles complete scripts; D1 exec expects statements on one line.
        await db.exec(sql.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim());
    }
});
after(async () => { await mf?.dispose(); });

test('secure setup, login, permissions, atomic approval and conflicts', async () => {
    assert.equal((await request('state', 'GET', undefined, '')).status, 401);
    assert.equal((await request('setup', 'POST', { setupToken: 'wrong', username: 'admin', name: 'Admin', password: adminPassword }, '')).status, 403);
    assert.equal((await request('setup', 'POST', { setupToken: 'test-setup-token', username: 'admin', name: 'Admin', password: adminPassword }, '')).status, 201);
    assert.equal((await request('setup', 'POST', { setupToken: 'test-setup-token', username: 'other', name: 'Other', password: adminPassword }, '')).status, 409);
    const login = await request('login', 'POST', { username: 'ADMIN', password: adminPassword }, '');
    assert.equal(login.status, 200);
    adminCookie = login.cookie; adminId = login.data.user.id;
    assert.ok(adminCookie); assert.ok(!JSON.stringify(login.data).includes('password'));
    for (const path of ['session', 'state']) {
        for (const headers of [{ Cookie: adminCookie }, { Cookie: adminCookie, 'X-NCHEF-Tab-Session': '0'.repeat(64) }, { 'X-NCHEF-Tab-Session': login.data.tabSession }]) {
            assert.equal((await mf.dispatchFetch(origin + '/api/' + path, { headers })).status, 401);
        }
    }
    assert.equal((await request('session')).data.user.id, adminId);
    assert.ok((await db.prepare('SELECT password_hash FROM users WHERE id = ?').bind(adminId).first()).password_hash.startsWith('pbkdf2-sha256:'));
    const chef = { id: crypto.randomUUID(), username: 'chef_test', name: 'Chef Test', role: 'cuisine_head', assignedLocations: ['brigade'], assignedSections: ['Indian'], password: userPassword };
    const sup = { id: crypto.randomUUID(), username: 'supervisor_test', name: 'Supervisor Test', role: 'executive_chef', assignedLocations: ['brigade'], password: userPassword };
    chefId = chef.id; supervisorId = sup.id;
    assert.equal((await save([{ entity: 'users', key: chef.id, value: chef }, { entity: 'users', key: sup.id, value: sup }])).status, 200);
    chefCookie = (await request('login', 'POST', { username: chef.username, password: userPassword }, '')).cookie;
    supervisorCookie = (await request('login', 'POST', { username: sup.username, password: userPassword }, '')).cookie;
    const purchaser={id:crypto.randomUUID(),username:'purchaser_test',name:'Purchaser Test',role:'purchaser',assignedLocations:['brigade'],password:userPassword};
    assert.equal((await save([{entity:'users',key:purchaser.id,value:purchaser}])).status,200);
    purchaserCookie=(await request('login','POST',{username:purchaser.username,password:userPassword},'')).cookie;
    const chefState = (await request('state', 'GET', undefined, chefCookie)).data;
    assert.equal(chefState.outlets.length, 1);
    assert.deepEqual(chefState.users.map(u => u.id), [chef.id]);
    assert.equal((await save([{ entity: 'users', key: adminId, value: { ...login.data.user, name: 'Hacked' } }], chefCookie)).status, 403);
    const requestId = crypto.randomUUID();
    const req = { id: requestId, itemId: 'item_01', itemName: 'Tuna', unit: 'pcs', outletId: 'brigade', outletName: 'BRIGADE', qty: 5, cuisine: 'Indian', status: 'Pending', requestedBy: 'Forged Admin' };
    assert.equal((await save([{ entity: 'requests', key: requestId, value: { ...req, outletId: 'cafe' } }], chefCookie)).status, 403);
    assert.equal((await save([{ entity: 'requests', key: requestId, value: { ...req, cuisine: 'Chinese' } }], chefCookie)).status, 403);
    const created = await save([{ entity: 'requests', key: requestId, value: req }], chefCookie);
    assert.equal(created.status, 200);
    assert.equal(created.data.requests[0].ownerId, chefId);
    assert.equal(created.data.requests[0].requestedBy, 'Chef Test');
    const unauthorized = await save([{ entity: 'requests', key: requestId, value: { ...created.data.requests[0], status: 'Approved' } }], supervisorCookie);
    assert.equal(unauthorized.status, 400);
    const indentId = crypto.randomUUID();
    const indent = { id: indentId, indentNumber: 'REQ-TEST-1', outletId: 'brigade', outletName: 'BRIGADE', status: 'Pending Approval', items: [{ itemId: 'item_01', originalQty: 5, revisedQty: 5, comment: '' }] };
    const consolidated = await save([{ entity: 'indents', key: indentId, value: indent }, { entity: 'requests', key: requestId, value: { ...created.data.requests[0], status: 'Consolidated', indentId } }], supervisorCookie);
    assert.equal(consolidated.status, 200, JSON.stringify(consolidated.data));
    const state = (await request('state')).data;
    const item = state.items.find(i => i.id === 'item_01');
    const approved = state.indents.find(i => i.id === indentId);
    const linked = state.requests.find(r => r.id === requestId);
    const changes = [{ entity: 'items', key: item.id, value: { ...item, allocations: { brigade: 5 } } }, { entity: 'indents', key: indentId, value: { ...approved, status: 'Approved' } }, { entity: 'requests', key: requestId, value: { ...linked, status: 'Approved' } }];
    assert.equal((await save(changes)).status, 400); // stock cannot be edited through catalog
    assert.equal((await request('state')).data.indents[0].status, 'Pending Approval');
    const stockAction = async (path, input, cookie = adminCookie) => request(path, 'POST', { ...input, operationId: crypto.randomUUID(), revision: (await request('state', 'GET', undefined, cookie)).data.revision }, cookie);
    assert.equal((await request('state')).data.indents.find(i=>i.id===indentId).status,'Pending Approval');
    const receiptInput = { vendorBillType:'cash', itemId:'item_01',outletId:'brigade',vendor:item.vendor,quantity:10,unitPrice:12.50 };
    assert.equal((await stockAction('stock/receipt',receiptInput,chefCookie)).status,403);
    assert.equal((await stockAction('stock/receipt',{...receiptInput,outletId:'cafe'},supervisorCookie)).status,403);
    assert.equal((await stockAction('stock/receipt',{...receiptInput,vendorBillType:undefined},purchaserCookie)).status,400);
    assert.equal((await stockAction('stock/receipt',{...receiptInput,vendorBillType:'invalid'},purchaserCookie)).status,400);
    const manualReceipt = await stockAction('stock/receipt',receiptInput,purchaserCookie);
    assert.equal(manualReceipt.status,200);
    assert.equal(manualReceipt.data.stockHistory.find(m=>m.kind==='receipt' && m.item_id===receiptInput.itemId).vendor_bill_type,'cash');
    const before = (await request('state')).data;
    assert.equal((await stockAction('indents/approve',{indentId},supervisorCookie)).status,403);
    const approval = {indentId,operationId:crypto.randomUUID(),revision:before.revision};
    const result=await request('indents/approve','POST',approval);
    assert.equal(result.status,200,JSON.stringify(result.data));
    assert.equal((await request('indents/approve','POST',approval)).status,200);
    const balance=async()=> (await db.prepare("SELECT quantity FROM outlet_stock WHERE item_id='item_01' AND outlet_id='brigade'").first()).quantity;
    assert.equal(await balance(),10);
    assert.equal((await stockAction('stock/distribute',{itemId:item.id,outletId:'brigade',cuisine:'Indian',quantity:6,requestId},purchaserCookie)).status,409);
    assert.equal((await stockAction('stock/distribute',{itemId:item.id,outletId:'brigade',cuisine:'Indian',quantity:2.5,requestId},purchaserCookie)).status,200);
    assert.equal(await balance(),7.5);
    assert.equal((await stockAction('stock/adjust',{itemId:item.id,outletId:'brigade',quantity:3},purchaserCookie)).status,400);
    assert.equal((await stockAction('stock/adjust',{itemId:item.id,outletId:'brigade',quantity:3,reason:'Physical count'},purchaserCookie)).status,200);
    assert.equal(await balance(),3);
    const sameStockRevision=(await request('state')).data.revision;
    const race=await Promise.all([1,2].map(()=>request('stock/distribute','POST',{itemId:item.id,outletId:'brigade',cuisine:'Indian',quantity:2,requestId,revision:sameStockRevision,operationId:crypto.randomUUID()},purchaserCookie)));
    assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);assert.equal(await balance(),1);
    const poId = crypto.randomUUID();
    const po = { id: poId, poNumber: 'PO-TEST-1', vendorId: 'v_01', outletId: 'brigade', items: [{ itemId: 'item_01', qty: 4 }], status: 'PO Raised' };
    assert.equal((await save([{ entity: 'purchase_orders', key: poId, value: po }])).status, 200);
    const poRevision = (await request('state', 'GET', undefined, supervisorCookie)).data.revision;
    const receipt = { poId, vendorBillType:'cash', prices:{item_01:15}, operationId: crypto.randomUUID(), revision: poRevision };
    assert.equal((await request('purchase-orders/receive', 'POST', receipt, purchaserCookie)).status, 200);
    assert.equal((await request('purchase-orders/receive', 'POST', receipt, purchaserCookie)).status, 200);
    assert.equal((await stockAction('purchase-orders/receive', { poId }, purchaserCookie)).status, 409);
    assert.equal(await balance(),5);
    const catalog={...item,id:'new_catalog',name:'New ingredient',active:true};
    assert.equal((await save([{entity:'items',key:catalog.id,value:catalog}],supervisorCookie)).status,403);
    assert.equal((await save([{entity:'items',key:catalog.id,value:catalog}],chefCookie)).status,403);
    assert.equal((await save([{entity:'items',key:'forged_stock',value:{...catalog,id:'forged_stock',bought:100}}],purchaserCookie)).status,400);
    const purchaserCreated=await save([{entity:'items',key:catalog.id,value:catalog}],purchaserCookie);
    assert.equal(purchaserCreated.status,200,JSON.stringify(purchaserCreated.data));
    const added=purchaserCreated.data.items.find(i=>i.id===catalog.id);
    assert.equal(added.bought,0);
    assert.deepEqual(added.allocations,{});
    assert.equal((await save([{entity:'items',key:catalog.id,value:{...added,name:'Supervisor edit'}}],purchaserCookie)).status,403);
    assert.equal((await save([{entity:'items',key:catalog.id,value:{...added,active:false}}],purchaserCookie)).status,403);
    assert.equal((await save([{entity:'items',key:catalog.id,value:null}],purchaserCookie)).status,400);
    assert.equal((await save([{entity:'items',key:'purchaser_duplicate',value:{...catalog,id:'purchaser_duplicate',name:' NEW INGREDIENT '}}],purchaserCookie)).status,409);
    assert.equal((await save([{entity:'items',key:'duplicate',value:{...catalog,id:'duplicate',name:' NEW INGREDIENT '}}])).status,409);
    assert.equal((await save([{entity:'items',key:item.id,value:{...item,unit:'litres'}}])).status,400);
    const deactivate={...catalog,active:false};
    assert.equal((await save([{entity:'items',key:catalog.id,value:deactivate}])).status,200);
    assert.equal((await db.prepare('SELECT active FROM items WHERE id=?').bind(catalog.id).first()).active,0);
    assert.equal((await request('state')).data.items.find(i=>i.id===catalog.id)?.active,false);
    assert.equal((await stockAction('stock/receipt',{...receiptInput,itemId:catalog.id})).status,400);
    assert.equal((await save([{entity:'items',key:catalog.id,value:catalog}])).status,200);
    assert.equal((await db.prepare('SELECT active FROM items WHERE id=?').bind(catalog.id).first()).active,1);
    assert.equal((await save([{entity:'items',key:catalog.id,value:null}])).status,400);
    assert.equal((await request('stock/consume','POST',{itemId:item.id,outletId:'brigade',quantity:1})).status,404);
    await db.prepare("UPDATE legacy_stock SET quantity=8 WHERE item_id='item_01'").run();
    assert.equal((await stockAction('stock/assign',{itemId:item.id,outletId:'brigade',quantity:3},purchaserCookie)).status,403);
    assert.equal((await stockAction('stock/assign',{itemId:item.id,outletId:'brigade',quantity:3})).status,200);
    assert.equal((await stockAction('stock/assign',{itemId:item.id,outletId:'cafe',quantity:2})).status,200);
    assert.equal((await db.prepare("SELECT quantity FROM legacy_stock WHERE item_id='item_01'").first()).quantity,3);
    assert.equal((await stockAction('stock/assign',{itemId:item.id,outletId:'brigade',quantity:4})).status,409);
    await db.prepare("UPDATE legacy_stock SET issue='Needs verification' WHERE item_id='item_01'").run();
    assert.equal((await stockAction('stock/assign',{itemId:item.id,outletId:'brigade',quantity:1})).status,409);
    assert.equal((await stockAction('stock/reconcile',{itemId:item.id,quantity:2,reason:'Verified physical count'})).status,200);
    assert.equal((await db.prepare("SELECT issue FROM legacy_stock WHERE item_id='item_01'").first()).issue,'');
    assert.equal((await save([{entity:'items',key:item.id,value:{...item,name:'Tuna revised'}}])).status,200);
    assert.ok((await request('state')).data.stockHistory.some(m=>m.item_name===item.name));
    assert.equal((await stockAction('cuisines/add',{name:'Test Cuisine'})).status,200);
    assert.equal((await stockAction('cuisines/add',{name:'Test Cuisine'})).status,409);
    assert.equal((await stockAction('cuisines/add',{name:'Other Cuisine'},supervisorCookie)).status,403);
    const standalone={id:crypto.randomUUID(),itemId:item.id,outletId:'cafe',cuisine:'Indian',qty:1,status:'Pending'};
    assert.equal((await save([{entity:'requests',key:standalone.id,value:standalone}])).status,200);
    assert.equal((await stockAction('requests/approve',{requestId:standalone.id,quantity:1},supervisorCookie)).status,403);
    const standaloneSaved=(await request('state')).data.requests.find(r=>r.id===standalone.id);
    assert.equal((await save([{entity:'requests',key:standalone.id,value:{...standaloneSaved,status:'Sent to Admin'}}])).status,200);
    const standaloneApproval={requestId:standalone.id,quantity:1,operationId:crypto.randomUUID(),revision:(await request('state')).data.revision};
    assert.equal((await request('requests/approve','POST',standaloneApproval)).status,200);
    assert.equal((await request('requests/approve','POST',standaloneApproval)).status,200);
    assert.equal((await stockAction('requests/approve',{requestId:standalone.id,quantity:1})).status,409);
    assert.equal((await db.prepare("SELECT quantity FROM outlet_stock WHERE item_id='item_01' AND outlet_id='cafe'").first()).quantity,2);
    const scoped=(await request('state','GET',undefined,supervisorCookie)).data;
    assert.ok(scoped.outletStock.every(s=>s.outlet_id==='brigade'));
    assert.ok(scoped.stockHistory.every(s=>s.outlet_id==='brigade'));
    assert.deepEqual(scoped.legacyStock,[]);
    assert.ok(scoped.stockHistory.some(m=>m.item_name===item.name && m.unit===item.unit && m.actor_name==='Purchaser Test'));
    await assert.rejects(db.prepare("DELETE FROM outlet_stock_history").run(),/append only/);
    assert.equal((await save(changes, adminCookie, before.revision)).status, 409);
    // Chef and supervisor requirements consolidate together; edited cuisine quantities drive approval.
    const catalogState=(await request('state')).data;
    const second=catalogState.items.find(i=>i.id==='item_02');
    assert.equal((await stockAction('stock/receipt',{itemId:second.id,outletId:'brigade',vendor:second.vendor,vendorBillType:'cash',quantity:20,unitPrice:10},purchaserCookie)).status,200);
    const chefRequirement={id:crypto.randomUUID(),itemId:second.id,outletId:'brigade',cuisine:'Indian',qty:6,status:'Pending'};
    const ownRequirement={id:crypto.randomUUID(),itemId:second.id,outletId:'brigade',cuisine:'Chinese',qty:4,status:'Pending'};
    const chefSaved=await save([{entity:'requests',key:chefRequirement.id,value:chefRequirement}],chefCookie);
    assert.equal(chefSaved.status,200);
    const ownSaved=await save([{entity:'requests',key:ownRequirement.id,value:ownRequirement}],supervisorCookie);
    assert.equal(ownSaved.status,200);
    const source=(await request('state')).data;
    assert.equal((await save([{entity:'purchase_orders',key:'bad_po',value:{...po,id:'bad_po',status:'PO Raised',items:[{itemId:item.id,qty:4,receivedQty:3}]}}])).status,400);
    const combinedId=crypto.randomUUID();
    const combined={id:combinedId,indentNumber:'REQ-CUISINE-TEST',outletId:'brigade',status:'Pending Approval',items:[{itemId:second.id,originalQty:10,revisedQty:7.5,comment:'Revised to match kitchen requirements',cuisineBreakdown:[{cuisine:'Indian',qty:2.5},{cuisine:'Chinese',qty:5}]}]};
    const combine=[{entity:'indents',key:combinedId,value:combined},...[[chefRequirement.id,2.5],[ownRequirement.id,5]].map(([key,revisedQty])=>({entity:'requests',key,value:{...source.requests.find(r=>r.id===key),revisedQty,status:'Consolidated',indentId:combinedId}}))];
    assert.equal((await save([{...combine[0],value:{...combined,items:[{...combined.items[0],revisedQty:8}]}},...combine.slice(1)],supervisorCookie)).status,400);
    assert.equal((await save(combine,supervisorCookie)).status,200);
    const linkedState=(await request('state')).data;
    assert.equal((await save([{entity:'requests',key:chefRequirement.id,value:{...linkedState.requests.find(r=>r.id===chefRequirement.id),revisedQty:99}}],supervisorCookie)).status,409);
    assert.equal((await stockAction('indents/approve',{indentId:combinedId})).status,200);
    assert.equal((await request('state')).data.outletStock.find(b=>b.item_id===second.id && b.outlet_id==='brigade').quantity,20);
    for(const [r,q,c] of [[chefRequirement,2.5,'Indian'],[ownRequirement,5,'Chinese']])assert.equal((await stockAction('stock/distribute',{itemId:second.id,outletId:'brigade',cuisine:c,quantity:q,requestId:r.id},purchaserCookie)).status,200);
    const cuisineState=(await request('state')).data;
    const moves=cuisineState.stockHistory.filter(m=>m.item_id===second.id && m.kind==='distribute');
    assert.equal(moves.filter(m=>m.cuisine==='Indian').reduce((sum,m)=>sum-m.delta,0),2.5);
    assert.equal(moves.filter(m=>m.cuisine==='Chinese').reduce((sum,m)=>sum-m.delta,0),5);
    assert.equal(cuisineState.outletStock.find(b=>b.item_id===second.id && b.outlet_id==='brigade').quantity,12.5);
    const latest = (await request('state')).data;
    const op = crypto.randomUUID();
    const vendorChange = { revision: latest.revision, operationId: op, changes: [{ entity: 'vendors', key: 'vendor_new', value: { id: 'vendor_new', name: 'New Vendor' } }] };
    assert.equal((await request('changes', 'POST', vendorChange)).status, 200);
    assert.equal((await request('changes', 'POST', vendorChange)).status, 200); // same command is idempotent
    const sameRevision = (await request('state')).data.revision;
    const simultaneous = await Promise.all([
        save([{ entity: 'vendors', key: 'vendor_a', value: { id: 'vendor_a', name: 'Vendor A' } }], adminCookie, sameRevision),
        save([{ entity: 'vendors', key: 'vendor_b', value: { id: 'vendor_b', name: 'Vendor B' } }], adminCookie, sameRevision),
    ]);
    assert.deepEqual(simultaneous.map(r => r.status).sort(), [200, 409]);
    const wrongOrigin = await mf.dispatchFetch(origin + '/api/logout', { method: 'POST', headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json', ...authHeaders(adminCookie) }, body: '{}' });
    assert.equal(wrongOrigin.status, 403);
    assert.equal((await request('logout', 'POST', {}, chefCookie)).status, 200);
    assert.equal((await request('state', 'GET', undefined, chefCookie)).status, 401);
    await db.prepare('UPDATE sessions SET expires_at = 0 WHERE user_id = ?').bind(supervisorId).run();
    assert.equal((await request('state', 'GET', undefined, supervisorCookie)).status, 401);
    const secureLogin = await mf.dispatchFetch('https://nchef.example/api/login', { method: 'POST', headers: { Origin: 'https://nchef.example', 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: adminPassword }) });
    assert.equal(secureLogin.status, 200);
    assert.match(secureLogin.headers.get('set-cookie'), /^__Host-nchef_session=/);
    assert.match(secureLogin.headers.get('set-cookie'), /HttpOnly; SameSite=Strict; Max-Age=28800; Secure/);
    for (let i = 0; i < 15; i++) assert.equal((await request('login', 'POST', { username: 'nonexistent', password: 'invalid-password-2026' }, '')).status, 401);
    assert.equal((await request('login', 'POST', { username: 'nonexistent', password: 'invalid-password-2026' }, '')).status, 429);
});

test('vendor orders save atomically, retry safely and receive per supplier', async () => {
    chefCookie=(await request('login','POST',{username:'chef_test',password:userPassword},'')).cookie;
    const vendorA={id:crypto.randomUUID(),name:'Order Supplier A'},vendorB={id:crypto.randomUUID(),name:'Order Supplier B'};
    await request('operations/category/add','POST',{name:'Order test',revision:(await request('state')).data.revision,operationId:crypto.randomUUID()});
    const rows=[vendorA,vendorB].map((vendor,index)=>({id:crypto.randomUUID(),name:'Supplier item '+index,category:'Order test',unit:'kg',vendor:vendor.name,bought:0,allocations:{},consumed:{}}));
    assert.equal((await save([...([vendorA,vendorB].map(value=>({entity:'vendors',key:value.id,value}))),...rows.map(value=>({entity:'items',key:value.id,value}))])).status,200);
    const indent={id:crypto.randomUUID(),indentNumber:'REQ-VENDOR-TEST',outletId:'brigade',status:'Pending Approval',items:rows.map(row=>({itemId:row.id,originalQty:4,revisedQty:3}))};
    const sourceRequests=rows.map(row=>({id:crypto.randomUUID(),itemId:row.id,outletId:'brigade',cuisine:'Indian',qty:4,revisedQty:3,status:'Consolidated',indentId:indent.id}));
    assert.equal((await save([{entity:'indents',key:indent.id,value:indent},...sourceRequests.map(value=>({entity:'requests',key:value.id,value}))])).status,200);
    const state=(await request('state')).data;
    const input={indentId:indent.id,expectedDelivery:'2026-10-20',items:rows.map((row,index)=>({itemId:row.id,qty:3,vendorId:[vendorA,vendorB][index].id,notes:'For supplier '+index})),operationId:crypto.randomUUID(),revision:state.revision};
    assert.equal((await request('purchase-orders/raise','POST',input,chefCookie)).status,403);
    assert.equal((await request('purchase-orders/raise','POST',{...input,operationId:crypto.randomUUID(),items:[input.items[0],{...input.items[1],vendorId:'missing'}]})).status,400);
    assert.equal((await request('state')).data.purchase_orders.filter(p=>p.indentId===indent.id).length,0);
    const result=await request('purchase-orders/raise','POST',input);
    assert.equal(result.status,200,JSON.stringify(result.data));
    const orders=result.data.purchase_orders.filter(p=>p.indentId===indent.id);
    assert.equal(orders.length,2);assert.deepEqual(orders.map(p=>p.items.length),[1,1]);
    assert.equal(result.data.stockHistory.length,state.stockHistory.length);
    assert.deepEqual(result.data.outletStock,state.outletStock);
    assert.equal(result.data.indents.find(i=>i.id===indent.id).status,'PO Raised (2 vendors)');
    for(const source of sourceRequests){const linked=result.data.requests.find(r=>r.id===source.id);assert.equal(linked.status,'PO Raised');assert.deepEqual(linked.purchaseOrderIds,orders.filter(p=>p.items.some(i=>i.itemId===source.itemId)).map(p=>p.id));}
    assert.equal((await request('purchase-orders/raise','POST',input)).status,200);
    assert.equal((await request('state')).data.purchase_orders.filter(p=>p.indentId===indent.id).length,2);
    const duplicate={...input,revision:(await request('state')).data.revision,operationId:crypto.randomUUID()};
    assert.equal((await request('purchase-orders/raise','POST',duplicate)).status,409);
    const receive={poId:orders[0].id,vendorBillType:'credit',prices:{[orders[0].items[0].itemId]:20},revision:(await request('state')).data.revision,operationId:crypto.randomUUID()};
    const received=await request('purchase-orders/receive','POST',receive);
    assert.equal(received.status,200,JSON.stringify(received.data));
    assert.equal(received.data.purchase_orders.find(p=>p.id===orders[0].id).status,'Received');
    assert.equal(received.data.purchase_orders.find(p=>p.id===orders[1].id).status,'PO Raised');
    assert.equal(received.data.outletStock.find(b=>b.item_id===orders[0].items[0].itemId&&b.outlet_id==='brigade').quantity,3);
});

test('deployed release health and stale-browser guards protect writes without altering transactions',async()=>{
    const health=await request('health','GET',undefined,'');
    assert.equal(health.status,200);assert.equal(health.data.release.commit,testReleaseCommit);assert.equal(health.data.release.version,'1.0.0');
    const before=(await request('state')).data;
    for(const clientRelease of [null,'b'.repeat(40)]) {
        const result=await request('changes','POST',{revision:before.revision,operationId:crypto.randomUUID(),changes:[{entity:'vendors',key:'stale-vendor',value:{id:'stale-vendor',name:'Should not save'}}]},adminCookie,clientRelease);
        assert.equal(result.status,409);assert.match(result.data.error,/Refresh this page/);
    }
    const after=(await request('state')).data;
    assert.equal(after.revision,before.revision);assert.equal(after.vendors.some(v=>v.id==='stale-vendor'),false);assert.deepEqual(after.outletStock,before.outletStock);
});

test('four-role workflow, receipt costs, thresholds, delivery issues and approved account requests',async()=>{
    const cmd=async(path,input,cookie=adminCookie)=>request(path,'POST',{...input,revision:(await request('state','GET',undefined,cookie)).data.revision,operationId:crypto.randomUUID()},cookie);
    const ok=async promise=>{const r=await promise;assert.equal(r.status,200,JSON.stringify(r.data));return r.data;};
    supervisorCookie=(await request('login','POST',{username:'supervisor_test',password:userPassword},'')).cookie;
    chefCookie=(await request('login','POST',{username:'chef_test',password:userPassword},'')).cookie;
    assert.equal((await request('session','GET',undefined,supervisorCookie)).data.user.role,'executive_chef');
    const state=await ok(request('state')),item=state.items.find(i=>i.id==='item_03');
    const receipt={itemId:item.id,outletId:'brigade',vendor:item.vendor,vendorBillType:'credit',quantity:20,unitPrice:10.25};
    assert.equal((await cmd('stock/receipt',receipt,supervisorCookie)).status,403);
    assert.equal((await cmd('stock/receipt',{...receipt,unitPrice:1.001},purchaserCookie)).status,400);
    const priced=await ok(cmd('stock/receipt',receipt,purchaserCookie));
    assert.equal(priced.outletStock.find(b=>b.item_id===item.id && b.outlet_id==='brigade').unit_cost_minor,1025);
    assert.equal(priced.stockHistory.find(m=>m.item_id===item.id && m.kind==='receipt').total_cost_minor,20500);
    await ok(save([{entity:'items',key:item.id,value:{...item,thresholdEnabled:true,threshold:5}}]));
    const req={id:crypto.randomUUID(),itemId:item.id,itemName:item.name,outletId:'brigade',cuisine:'Indian',qty:10,status:'Pending'};
    await ok(save([{entity:'requests',key:req.id,value:req}],chefCookie));
    const current=(await request('state')).data.requests.find(r=>r.id===req.id);
    const indent={id:crypto.randomUUID(),indentNumber:'REQ-OPERATIONS',outletId:'brigade',status:'Pending Approval',items:[{itemId:item.id,originalQty:10,revisedQty:10,cuisineBreakdown:[{cuisine:'Indian',qty:10}]}]};
    await ok(save([{entity:'indents',key:indent.id,value:indent},{entity:'requests',key:req.id,value:{...current,status:'Consolidated',indentId:indent.id}}],supervisorCookie));
    const forwarded=(await request('state')).data;
    await ok(save([{entity:'indents',key:indent.id,value:{...forwarded.indents.find(i=>i.id===indent.id),items:[{...indent.items[0],revisedQty:8,cuisineBreakdown:[{cuisine:'Indian',qty:8}]}]}},{entity:'requests',key:req.id,value:{...forwarded.requests.find(r=>r.id===req.id),revisedQty:8}}],purchaserCookie));
    const approved=await ok(cmd('indents/approve',{indentId:indent.id},purchaserCookie));
    const balance=s=>s.outletStock.find(b=>b.item_id===item.id && b.outlet_id==='brigade').quantity;
    assert.equal(balance(approved),20,'Approval does not issue stock');
    const raised=await ok(cmd('purchase-orders/raise',{indentId:indent.id,items:[{itemId:item.id,qty:8,vendorId:state.vendors.find(v=>v.name===item.vendor).id}]},purchaserCookie));
    assert.equal(raised.indents.find(i=>i.id===indent.id).status,'Approved','Can purchase after approval');
    const issued=await ok(cmd('stock/distribute',{itemId:item.id,outletId:'brigade',cuisine:'Indian',quantity:8,requestId:req.id},purchaserCookie));
    assert.equal(balance(issued),12);
    const delivery=issued.operationRecords.find(r=>r.kind==='delivery' && r.requestId===req.id);
    assert.equal((await cmd('operations/deliveries/confirm',{id:delivery.id,receivedQuantity:6,reject:true,reason:'Other',affectedQuantity:2,message:''},chefCookie)).status,400);
    const reportInput={id:delivery.id,receivedQuantity:6,reject:true,reason:'Less quantity',affectedQuantity:2};
    const reported=await ok(cmd('operations/deliveries/confirm',reportInput,chefCookie));
    assert.equal(balance(reported),12,'Confirmation does not deduct stock');
    for(const cookie of [adminCookie,purchaserCookie,supervisorCookie])assert.ok((await request('state','GET',undefined,cookie)).data.operationRecords.some(n=>n.kind==='notification' && n.sourceId===delivery.id));
    assert.equal((await cmd('operations/deliveries/resolve',{id:delivery.id,resolution:'wastage',note:'Not received'},purchaserCookie)).status,400);
    await ok(cmd('operations/deliveries/resolve',{id:delivery.id,resolution:'shortage',note:'Confirmed missing on arrival'},purchaserCookie));
    assert.equal((await request('state')).data.operationRecords.some(r=>r.kind==='wastage' && r.deliveryId===delivery.id),false);
    const alerts=async()=> (await request('state')).data.operationRecords.filter(r=>r.kind==='notification' && r.sourceId==='threshold_'+item.id+'_brigade').length;
    await ok(cmd('stock/adjust',{itemId:item.id,outletId:'brigade',quantity:5,reason:'Physical count'},purchaserCookie));assert.equal(await alerts(),1);
    await ok(cmd('stock/adjust',{itemId:item.id,outletId:'brigade',quantity:4,reason:'Physical count'},purchaserCookie));assert.equal(await alerts(),1);
    await ok(cmd('stock/receipt',{...receipt,quantity:10,unitPrice:12},purchaserCookie));
    await ok(cmd('stock/adjust',{itemId:item.id,outletId:'brigade',quantity:5,reason:'Physical count'},purchaserCookie));assert.equal(await alerts(),2);
    const other=state.items.find(i=>i.id==='item_04');
    await ok(cmd('stock/receipt',{itemId:other.id,outletId:'brigade',vendor:other.vendor,vendorBillType:'credit',quantity:10,unitPrice:15},purchaserCookie));
    const quality=await ok(cmd('stock/distribute',{itemId:other.id,outletId:'brigade',cuisine:'Indian',quantity:4},purchaserCookie));
    const bad=quality.operationRecords.filter(r=>r.kind==='delivery' && r.itemId===other.id).at(-1);
    await ok(cmd('operations/deliveries/confirm',{id:bad.id,receivedQuantity:4,reject:true,reason:'Quality issues',affectedQuantity:2},chefCookie));
    await ok(cmd('stock/receipt',{itemId:other.id,outletId:'brigade',vendor:other.vendor,vendorBillType:'credit',quantity:1,unitPrice:20},purchaserCookie));
    const operationId=crypto.randomUUID(),revision=(await request('state')).data.revision;
    const resolve={id:bad.id,resolution:'wastage',note:'Spoilage confirmed',operationId,revision};
    const wasted=await ok(request('operations/deliveries/resolve','POST',resolve,purchaserCookie));
    const waste=wasted.operationRecords.find(r=>r.kind==='wastage' && r.deliveryId===bad.id);
    assert.equal(waste.totalCostMinor,4000);
    assert.equal(wasted.outletStock.find(b=>b.item_id===other.id && b.outlet_id==='brigade').quantity,7,'Issued wastage is not deducted twice');
    const retried=await ok(request('operations/deliveries/resolve','POST',resolve,purchaserCookie));
    assert.equal(retried.operationRecords.filter(r=>r.kind==='wastage' && r.deliveryId===bad.id).length,1);
    const adminState=(await request('state')).data;
    assert.ok(adminState.operationRecords.some(r=>r.kind==='notification' && r.sourceId===waste.id));
    const replaceSource=await ok(cmd('stock/distribute',{itemId:other.id,outletId:'brigade',cuisine:'Indian',quantity:2},purchaserCookie));
    const missing=replaceSource.operationRecords.filter(r=>r.kind==='delivery' && r.itemId===other.id).at(-1);
    await ok(cmd('operations/deliveries/confirm',{id:missing.id,receivedQuantity:0,reject:true,reason:'Not available',affectedQuantity:2},chefCookie));
    const replaced=await ok(cmd('operations/deliveries/resolve',{id:missing.id,resolution:'replacement',note:'Issued replacement stock'},purchaserCookie));
    const replacement=replaced.operationRecords.find(r=>r.kind==='delivery' && r.replacementFor===missing.id);
    assert.equal(replacement.quantity,2);
    assert.equal(replaced.outletStock.find(b=>b.item_id===other.id && b.outlet_id==='brigade').quantity,3);
    await ok(cmd('operations/deliveries/confirm',{id:replacement.id,receivedQuantity:2,reject:true,reason:'Quality issues',affectedQuantity:1},chefCookie));
    assert.equal((await cmd('operations/deliveries/resolve',{id:replacement.id,resolution:'replacement',note:'Need disposition'},purchaserCookie)).status,400);
    const returned=await ok(cmd('operations/deliveries/resolve',{id:replacement.id,resolution:'return',note:'Inspected usable goods returned'},purchaserCookie));
    assert.equal(returned.outletStock.find(b=>b.item_id===other.id && b.outlet_id==='brigade').quantity,4);
    assert.equal((await cmd('operations/deliveries/resolve',{id:replacement.id,resolution:'return',note:'Duplicate return'},purchaserCookie)).status,409);
    const date=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
    await ok(cmd('operations/receipts/reconcile',{outletId:'brigade',vendor:other.vendor,date,vendorTotal:170},purchaserCookie));
    assert.ok((await request('state')).data.operationRecords.some(r=>r.kind==='reconciliation' && r.vendorTotalMinor===17000));
    assert.equal((await cmd('operations/unit/add',{name:'kg'},purchaserCookie)).status,403);
    await ok(cmd('operations/unit/add',{name:'Test unit'}));
    assert.equal((await cmd('operations/unit/add',{name:' TEST UNIT '})).status,409);
    const requested=await ok(cmd('operations/accounts/request',{name:'New Cuisine Head',role:'cuisine_head',outletId:'brigade',cuisine:'Indian'},purchaserCookie));
    const account=requested.operationRecords.find(r=>r.kind==='account_request' && r.name==='New Cuisine Head');
    const revisedAccount={id:account.id,name:'Revised Cuisine Head',role:'cuisine_head',outletId:'brigade',cuisine:'Indian'};
    assert.equal((await cmd('operations/accounts/request-recheck',{id:account.id,reason:'Verify the name'},purchaserCookie)).status,403);
    await ok(cmd('operations/accounts/request-recheck',{id:account.id,reason:'Verify the name'}));
    const accountNotice=(await request('state','GET',undefined,purchaserCookie)).data.operationRecords.find(r=>r.eventType==='account_recheck_requested' && r.sourceId===account.id);
    assert.match(accountNotice.message,/Verify the name/);
    assert.equal((await cmd('operations/accounts/resolve',{id:account.id,approve:false,reason:'Reject'})).status,409);
    const accountResubmitted=await ok(cmd('operations/accounts/request',revisedAccount,purchaserCookie));
    assert.equal(accountResubmitted.operationRecords.find(r=>r.id===account.id).status,'Pending');
    assert.equal(accountResubmitted.operationRecords.find(r=>r.id===accountNotice.id).read,true);
    const user={username:'approved_head',name:revisedAccount.name,role:'cuisine_head',assignedLocations:['brigade'],assignedSections:['Indian'],password:userPassword};
    assert.equal((await cmd('operations/accounts/resolve',{id:account.id,approve:true,user},purchaserCookie)).status,403);
    assert.equal((await save([{entity:'users',key:'forged_head',value:{...user,id:'forged_head'}}],supervisorCookie)).status,403);
    await ok(cmd('operations/accounts/resolve',{id:account.id,approve:true,user}));
    assert.equal((await request('login','POST',{username:user.username,password:userPassword},'')).status,200);
    assert.equal((await cmd('operations/accounts/request',{name:'Out of scope',role:'executive_chef',outletId:'cafe'},purchaserCookie)).status,403);
    assert.equal((await cmd('stock/distribute',{itemId:other.id,outletId:'brigade',cuisine:'Indian',quantity:1,replacementFor:bad.id},purchaserCookie)).status,403);
    assert.ok((await request('state','GET',undefined,purchaserCookie)).data.outletStock.every(b=>b.outlet_id==='brigade'));
});

test('bulk legacy CSV validates the whole sheet and imports atomically with safe retry and duplicate detection',async()=>{
    const state=(await request('state')).data,item=state.items.find(i=>i.id==='item_01'),other=state.items.find(i=>i.id==='item_02');
    const {encodeCSV,importHeaders}=await import('../shared/legacy-import.mjs');
    const good=encodeCSV([importHeaders,['brigade',item.name,item.category,item.unit,2,8.25],['brigade',other.name,other.category,other.unit,3,'']]);
    const call=(path,input,cookie=purchaserCookie)=>request('stock/legacy-import'+path,'POST',input,cookie);
    const invalid=encodeCSV([importHeaders,['cafe',item.name,'Typo','bad',-2,1.111],['brigade',other.name,other.category,other.unit,'oops','']]);
    const bad=await call('/validate',{csv:invalid});assert.equal(bad.status,422);
    assert.ok(bad.data.errors.some(e=>e.row===2 && e.column==='Category'));assert.ok(bad.data.errors.some(e=>e.row===3 && e.column==='Quantity'));
    assert.equal((await call('',{csv:invalid,operationId:crypto.randomUUID(),revision:state.revision})).status,422);
    assert.equal((await request('state')).data.revision,state.revision,'Invalid upload changes nothing');
    assert.equal((await call('/validate',{csv:good},chefCookie)).status,403);
    assert.equal((await call('/validate',{csv:good},supervisorCookie)).status,403);
    const validated=await call('/validate',{csv:good});assert.equal(validated.status,200,JSON.stringify(validated.data));assert.equal(validated.data.rows.length,2);
    const stale={csv:good,revision:validated.data.revision-1,operationId:crypto.randomUUID()};
    assert.equal((await call('',stale)).status,409);
    const input={csv:good,revision:validated.data.revision,operationId:crypto.randomUUID()};
    const imported=await call('',input);assert.equal(imported.status,200,JSON.stringify(imported.data));
    for(const [i,qty] of [[item,2],[other,3]]){
        const before=state.outletStock.find(b=>b.item_id===i.id && b.outlet_id==='brigade');
        const after=imported.data.outletStock.find(b=>b.item_id===i.id && b.outlet_id==='brigade');
        assert.equal(after.quantity,(before?.quantity || 0)+qty);
        assert.equal(after.unit_cost_minor,before?.unit_cost_minor ?? (i.id===item.id?825:null));
    }
    assert.equal(imported.data.stockHistory.filter(m=>m.operation_id===input.operationId && m.kind==='opening').length,2);assert.ok(imported.data.stockHistory.filter(m=>m.operation_id===input.operationId).every(m=>m.vendor==='Legacy Stock'));
    const retry=await call('',input);assert.equal(retry.status,200);assert.equal(retry.data.revision,imported.data.revision);
    assert.equal((await call('',{...input,revision:imported.data.revision,operationId:crypto.randomUUID()})).status,422);
    assert.equal((await call('/validate',{csv:good})).status,422);
    assert.equal((await request('state')).data.revision,imported.data.revision);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action='legacy_import'").first()).n,1);
});

test('bulk receipts allow repeat deliveries on different dates and block duplicate sheets across approval', async () => {
    const { bulkReceiptHeaders } = await import('../shared/bulk-receipt.mjs');
    const { encodeCSV } = await import('../shared/legacy-import.mjs');
    const { dayIST } = await import('../worker/operations.mjs');
    const { digest } = await import('../worker/auth.mjs');
    const { category, unit, vendor } = (await request('state')).data.items.find(item => item.id === 'item_01');
    const item = { id: 'bulk_date_test', name: 'Bulk Date Test', category, unit, vendor };
    const created = await save([{ entity: 'items', key: item.id, value: item }]);
    assert.equal(created.status, 200, JSON.stringify(created.data));
    const sheet = (date, notes = '') => encodeCSV([bulkReceiptHeaders, ['brigade', date, item.id, item.unit, 4, 12.5, notes]]);
    const today = dayIST();
    const yesterday = dayIST(Date.now() - 86400000);
    const call = (path, input, cookie) => request('stock/bulk-receipt' + path, 'POST', input, cookie);
    const command = async (path, input, cookie) => call(path, { vendorBillType: 'credit', ...input, revision: (await request('state')).data.revision, operationId: crypto.randomUUID() }, cookie);

    const firstInput = { vendorBillType: 'credit', csv: sheet(yesterday), revision: created.data.revision, operationId: crypto.randomUUID() };
    const first = await call('', firstInput);
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.equal((await call('', firstInput)).data.revision, first.data.revision);
    assert.equal((await call('/validate', { csv: sheet(yesterday) })).status, 422);

    const legacyFingerprint = await digest(JSON.stringify([['brigade', item.id, 4, 1250]]));
    await db.prepare("UPDATE audit_events SET entity_id=? WHERE action='bulk_receipt' AND json_extract(details_json, '$.operationId')=?").bind(legacyFingerprint, firstInput.operationId).run();
    assert.equal((await call('/validate', { csv: sheet(yesterday) })).status, 422);
    assert.equal((await call('/validate', { csv: sheet(today) })).status, 200);

    const pending = await command('/request', { csv: sheet('') }, purchaserCookie);
    assert.equal(pending.status, 200, JSON.stringify(pending.data));
    const sameDay = sheet(today.split('-').reverse().join('/'), 'Different notes');
    const pagedDuplicate = await mf.dispatchFetch(origin + '/api/stock/bulk-receipt/validate', {
        method: 'POST', headers: { ...authHeaders(adminCookie), Origin: origin, 'Content-Type': 'application/json', 'X-NCHEF-Workspace': 'paged', 'X-NCHEF-Client-Release': testReleaseCommit },
        body: JSON.stringify({ csv: sameDay })
    });
    assert.equal(pagedDuplicate.status, 422);
    assert.match((await pagedDuplicate.json()).error, /awaiting Admin approval/);

    const state = (await request('state')).data;
    const pendingRecord = state.operationRecords.find(record => record.batchId === pending.data.batchSummary.batchId);
    await db.prepare("UPDATE operation_records SET payload_json=json_set(payload_json, '$.fingerprint', ?) WHERE id=?").bind(legacyFingerprint, pendingRecord.id).run();
    assert.match((await call('/validate', { csv: sameDay })).data.error, /awaiting Admin approval/);
    const approved = await command('/resolve', { requestId: pendingRecord.id, approve: true });
    assert.equal(approved.status, 200, JSON.stringify(approved.data));
    assert.equal((await command('', { csv: sameDay })).status, 422);
    assert.equal((await db.prepare('SELECT quantity FROM outlet_stock WHERE item_id=? AND outlet_id=?').bind(item.id, 'brigade').first()).quantity, 8);
});

test('release health rejects a database missing the operations schema',async()=>{
    await db.prepare('ALTER TABLE operation_records RENAME TO operation_records_unavailable').run();
    try {assert.equal((await request('health','GET',undefined,'')).status,500);}
    finally {await db.prepare('ALTER TABLE operation_records_unavailable RENAME TO operation_records').run();}
    assert.equal((await request('health','GET',undefined,'')).status,200);
});

test('release maintenance prevents business writes atomically while health and reads remain available',async()=>{
    const before=(await request('state')).data;
    const lock=readFileSync('scripts/sql/release-maintenance-on.sql','utf8');
    await db.exec(lock.replace(/--[^\n]*/g,'').replace(/\s+/g,' ').trim());
    try {
        assert.equal((await request('health','GET',undefined,'')).status,200);
        const result=await save([{entity:'vendors',key:'maintenance_test_vendor',value:{id:'maintenance_test_vendor',name:'Must not save during maintenance'}}]);
        assert.equal(result.status,503);assert.match(result.data.error,/temporarily paused/);
        const after=(await request('state')).data;
        assert.equal(after.revision,before.revision);
        assert.equal(after.vendors.some(v=>v.id==='maintenance_test_vendor'),false);
    } finally {await db.exec(readFileSync('scripts/sql/release-maintenance-off.sql','utf8').replace(/--[^\n]*/g,'').replace(/\s+/g,' ').trim());}
});


test('review workflow: four-character credentials, date rules, edit cutoff, consolidation recall and atomic retries',async()=>{
 const ok=async promise=>{const r=await promise;assert.equal(r.status,200,JSON.stringify(r.data));return r.data;};
 const outletId='review_'+crypto.randomUUID(),password='1234';
 const roles=['executive_chef','cuisine_head','purchaser'];
 const users=roles.map(role=>({id:crypto.randomUUID(),username:'review_'+role,name:'Review '+role,role,assignedLocations:[outletId],assignedSections:role==='cuisine_head'?['Indian']:[],password}));
 await ok(save([{entity:'outlets',key:outletId,value:{id:outletId,name:'REVIEW OUTLET'}},...users.map(value=>({entity:'users',key:value.id,value}))]));
 const cookies={};for(const user of users)cookies[user.role]=(await request('login','POST',{username:user.username,password},'')).cookie;
 const head=cookies.cuisine_head,exec=cookies.executive_chef,purchaser=cookies.purchaser;
 const cmd=async(path,input,cookie)=>request(path,'POST',{...input,operationId:crypto.randomUUID(),revision:(await request('state','GET',undefined,cookie)).data.revision},cookie);
 const state=await ok(request('state'));const item=state.items.find(i=>i.active!==false);
 const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
 const yesterday=new Date(Date.parse(today+'T00:00:00Z')-86400000).toISOString().slice(0,10);
 const req={id:crypto.randomUUID(),itemId:item.id,itemName:item.name,outletId:outletId,cuisine:'Indian',qty:4,status:'Pending',date:today};
 const backdated={...req,date:yesterday,backdateJustification:'Late entry'};
 const revision=state.revision;
 assert.equal((await save([{entity:'requests',key:req.id,value:backdated}],head)).status,400);
 assert.equal((await request('state')).data.revision,revision);
 const late={...backdated,id:crypto.randomUUID()};
 assert.equal((await save([{entity:'requests',key:late.id,value:{...late,backdateJustification:''}}],exec)).status,400);
 await ok(save([{entity:'requests',key:late.id,value:late}],exec));
 const lateState=(await request('state')).data;
 const lateAlerts=lateState.operationRecords.filter(r=>r.kind==='notification' && r.sourceId===late.id);
 assert.ok((await request('state','GET',undefined,purchaser)).data.operationRecords.some(n=>n.kind==='notification' && n.sourceId===late.id && n.userId===users.find(u=>u.role==='purchaser').id));
 assert.ok(lateAlerts.some(n=>n.userId===adminId));
 assert.ok(!(await request('state','GET',undefined,head)).data.operationRecords.some(n=>n.kind==='notification' && n.sourceId===late.id));
 await ok(save([{entity:'requests',key:req.id,value:req}],head));
 await ok(cmd('operations/requests/edit',{id:req.id,quantity:5},head));
 let current=(await request('state')).data.requests.find(r=>r.id===req.id);
 await ok(save([{entity:'requests',key:req.id,value:{...current,status:'Accepted'}}],exec));
 assert.equal((await cmd('operations/requests/edit',{id:req.id,quantity:6},head)).status,409);
 current=(await request('state')).data.requests.find(r=>r.id===req.id);
 assert.equal((await save([{entity:'requests',key:req.id,value:{...current,qty:6}}],head)).status,409);
 const indent={id:crypto.randomUUID(),indentNumber:'REQ-REVIEW-1',outletId,status:'Pending Approval',items:[{itemId:item.id,originalQty:5,revisedQty:3,cuisineBreakdown:[{cuisine:'Indian',qty:3}]}]};
 const changes=[{entity:'indents',key:indent.id,value:indent},{entity:'requests',key:req.id,value:{...current,status:'Consolidated',indentId:indent.id,revisedQty:3}}];
 const beforeMissing=(await request('state')).data.revision;
 assert.equal((await save(changes,exec)).status,400);assert.equal((await request('state')).data.revision,beforeMissing);
 changes[0].value.items[0].comment='Reduced kitchen requirement';await ok(save(changes,exec));
 const duplicate={...indent,id:crypto.randomUUID(),indentNumber:'REQ-REVIEW-DUP'};
 assert.equal((await save([{entity:'indents',key:duplicate.id,value:duplicate}],exec)).status,409);
 const recall={id:indent.id,operationId:crypto.randomUUID(),revision:(await request('state')).data.revision};
 assert.equal((await request('operations/indents/recall','POST',recall,head)).status,403);
 const recalled=await ok(request('operations/indents/recall','POST',recall,exec));
 assert.equal(recalled.indents.some(i=>i.id===indent.id),false);assert.equal(recalled.requests.find(r=>r.id===req.id).status,'Accepted');
 assert.equal(recalled.requests.find(r=>r.id===req.id).indentId,undefined);
 const retry=await ok(request('operations/indents/recall','POST',recall,exec));assert.equal(retry.revision,recalled.revision);
 assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM operation_records WHERE json_extract(payload_json,'$.eventType')='indent_recall' AND json_extract(payload_json,'$.indentId')=?").bind(indent.id).first()).n,1);
 const fresh={...req,id:crypto.randomUUID(),qty:2};await ok(save([{entity:'requests',key:fresh.id,value:fresh}],head));
 const snapshot=(await request('state')).data;
 const combined={...indent,id:crypto.randomUUID(),indentNumber:'REQ-REVIEW-2',items:[{itemId:item.id,originalQty:7,revisedQty:5,comment:'Recalled and combined with new requirement',cuisineBreakdown:[{cuisine:'Indian',qty:5}]}]};
 await ok(save([{entity:'indents',key:combined.id,value:combined},...[req.id,fresh.id].map(id=>({entity:'requests',key:id,value:{...snapshot.requests.find(r=>r.id===id),status:'Consolidated',indentId:combined.id}}))],exec));
 const recheckPath='operations/indents/request-recheck';
 const details={id:combined.id,reason:'Confirm the revised quantity'};
 assert.equal((await cmd(recheckPath,details,purchaser)).status,403);
 for(const reason of [' ','.','  No  '])assert.equal((await cmd(recheckPath,{...details,reason},adminCookie)).status,400);
 const recheckInput={...details,operationId:crypto.randomUUID(),revision:(await request('state')).data.revision};
 const rechecked=await ok(request(recheckPath,'POST',recheckInput));
 assert.equal(rechecked.indents.find(i=>i.id===combined.id).recheckReason,details.reason);
 assert.deepEqual(rechecked.requests.filter(r=>r.indentId===combined.id).map(r=>r.status),['Recheck Requested','Recheck Requested']);
 assert.deepEqual(rechecked.outletStock,snapshot.outletStock);
 assert.equal((await ok(request(recheckPath,'POST',recheckInput))).revision,rechecked.revision);
 assert.equal((await cmd('indents/approve',{indentId:combined.id},adminCookie)).status,409);
 assert.equal((await save([{entity:'indents',key:combined.id,value:null}])).status,409);
 const chefView=await ok(request('state','GET',undefined,exec));
 const notice=chefView.operationRecords.find(n=>n.eventType==='indent_recheck_requested' && n.indentId===combined.id);
 assert.equal(notice.read,false);assert.match(notice.message,/Confirm the revised quantity/);
 assert.ok(!(await ok(request('state','GET',undefined,head))).operationRecords.some(n=>n.id===notice.id));
 const lines=chefView.requests.filter(r=>r.indentId===combined.id).map(r=>({id:r.id,expectedQuantity:r.qty,expectedStatus:r.status,quantity:r.revisedQty ?? r.qty}));
 assert.equal((await cmd('operations/requests/review',{lines:lines.slice(0,1)},exec)).status,409);
 const reviewResponse=await mf.dispatchFetch(origin+'/api/operations/requests/review',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',...authHeaders(exec),'X-NCHEF-Workspace':'paged','X-NCHEF-Client-Release':testReleaseCommit},body:JSON.stringify({lines,operationId:crypto.randomUUID(),revision:chefView.revision})});
 const reviewed=await reviewResponse.json();assert.equal(reviewResponse.status,200,JSON.stringify(reviewed));
 assert.equal(reviewed.operationRecords.find(n=>n.id===notice.id).read,true);
 assert.ok(reviewed.requests.filter(r=>[req.id,fresh.id].includes(r.id)).every(r=>r.status==='Accepted' && !r.indentId));
 const resubmitted={...combined,id:crypto.randomUUID(),indentNumber:'REQ-REVIEW-3'};
 await ok(save([{entity:'indents',key:resubmitted.id,value:resubmitted},...[req.id,fresh.id].map(id=>({entity:'requests',key:id,value:{...reviewed.requests.find(r=>r.id===id),status:'Consolidated',indentId:resubmitted.id}}))],exec));
 const staleRecall={id:resubmitted.id,operationId:crypto.randomUUID(),revision:(await request('state')).data.revision};
 await ok(cmd('indents/approve',{indentId:resubmitted.id},purchaser));
 assert.equal((await request('operations/indents/recall','POST',staleRecall,exec)).status,409);
 assert.equal((await cmd('operations/indents/recall',{id:resubmitted.id},exec)).status,409);
 const after=(await request('state')).data;assert.equal(after.indents.find(i=>i.id===resubmitted.id).status,'Approved');
 const individual={...req,id:crypto.randomUUID()};
 const submitted=await ok(save([{entity:'requests',key:individual.id,value:individual}],head));
 await ok(save([{entity:'requests',key:individual.id,value:{...submitted.requests.find(r=>r.id===individual.id),status:'Sent to Admin',forwardedById:users[0].id}}],exec));
 const held=await ok(cmd('operations/requests/request-recheck',{id:individual.id,reason:'Verify serving count'},adminCookie));
 assert.equal(held.requests.find(r=>r.id===individual.id).status,'Recheck Requested');
 assert.equal((await cmd('requests/approve',{requestId:individual.id,quantity:4},adminCookie)).status,409);
 assert.equal((await cmd('operations/requests/resubmit-recheck',{id:individual.id,quantity:3},head)).status,403);
 const individualResubmitted=await ok(cmd('operations/requests/resubmit-recheck',{id:individual.id,quantity:3},exec));
 const revised=individualResubmitted.requests.find(r=>r.id===individual.id);
 assert.deepEqual([revised.status,revised.qty,revised.revisedQty],['Sent to Admin',4,3]);
 assert.equal(individualResubmitted.operationRecords.find(r=>r.eventType==='request_recheck_requested' && r.sourceId===individual.id).read,true);
 await ok(cmd('requests/approve',{requestId:individual.id,quantity:3},adminCookie));

 const purchaserIndent={...indent,id:crypto.randomUUID(),indentNumber:'REQ-PURCHASER-RECHECK',items:[{itemId:item.id,originalQty:4,revisedQty:4,cuisineBreakdown:[{cuisine:'Indian',qty:4}]}]};
 const purchaserRequest={...req,id:crypto.randomUUID(),status:'Consolidated',indentId:purchaserIndent.id};
 await ok(save([{entity:'indents',key:purchaserIndent.id,value:purchaserIndent},{entity:'requests',key:purchaserRequest.id,value:purchaserRequest}],purchaser));
 await ok(cmd('operations/indents/request-recheck',{id:purchaserIndent.id,reason:'Confirm quantities'},adminCookie));
 const resubmit={id:purchaserIndent.id,lines:[{id:purchaserRequest.id,quantity:2.5}]};
 assert.equal((await cmd('operations/indents/resubmit-recheck',resubmit,exec)).status,403);
 const purchaserResubmitted=await ok(cmd('operations/indents/resubmit-recheck',resubmit,purchaser));
 const revisedIndent=purchaserResubmitted.indents.find(i=>i.id===purchaserIndent.id);
 assert.equal(revisedIndent.status,'Pending Approval');
 assert.deepEqual(revisedIndent.items[0].cuisineBreakdown,[{cuisine:'Indian',qty:2.5}]);
 assert.equal(purchaserResubmitted.operationRecords.find(r=>r.eventType==='indent_recheck_requested' && r.indentId===purchaserIndent.id).read,true);
 await ok(cmd('indents/approve',{indentId:purchaserIndent.id},adminCookie));
 const later={...indent,id:crypto.randomUUID(),indentNumber:'REQ-REVIEW-NEXT',items:[{itemId:item.id,originalQty:1,revisedQty:1}]};
 await ok(save([{entity:'indents',key:later.id,value:later}],exec));
});

test('manual legacy entry is ordinary outlet stock with safe retries and no central pool increment',async()=>{
 const before=(await request('state')).data,item=before.items.find(i=>i.active!==false);
 const input={operationId:crypto.randomUUID(),revision:before.revision,outletId:'brigade',itemId:item.id,quantity:2,unitPrice:3};
 const result=await request('stock/opening','POST',input,purchaserCookie);assert.equal(result.status,200,JSON.stringify(result.data));
 const old=before.outletStock.find(b=>b.outlet_id==='brigade' && b.item_id===item.id)?.quantity || 0;
 assert.equal(result.data.outletStock.find(b=>b.outlet_id==='brigade' && b.item_id===item.id).quantity,old+2);
 const history=result.data.stockHistory.find(m=>m.operation_id===input.operationId);assert.equal(history.vendor,'Legacy Stock');
 const adminState=(await request('state')).data;assert.deepEqual(adminState.legacyStock,before.legacyStock);
 const retry=await request('stock/opening','POST',input,purchaserCookie);assert.equal(retry.status,200);assert.equal(retry.data.revision,result.data.revision);
 assert.equal((await request('stock/opening','POST',{...input,operationId:crypto.randomUUID(),revision:retry.data.revision},chefCookie)).status,403);
});

test('vendor receiving saves partial usable quantities, prices and rejection audit atomically',async()=>{
 const state=(await request('state')).data,item=state.items.find(i=>i.active!==false),vendor=state.vendors.find(v=>v.name===item.vendor);
 const po={id:crypto.randomUUID(),poNumber:'PO-QUALITY-TEST',outletId:'brigade',vendorId:vendor.id,vendorName:vendor.name,status:'PO Raised',items:[{itemId:item.id,itemName:item.name,unit:item.unit,qty:10}]};
 assert.equal((await save([{entity:'purchase_orders',key:po.id,value:po}])).status,200);
 const before=(await request('state')).data,quantity=before.outletStock.find(b=>b.outlet_id==='brigade' && b.item_id===item.id)?.quantity || 0;
 const input={poId:po.id,vendorBillType:'cash',revision:before.revision,operationId:crypto.randomUUID(),lines:[{itemId:item.id,receivedQuantity:8,rejectedQuantity:2,reason:'Quality issues',unitPrice:12.5}]};
 const partial=await request('purchase-orders/receive','POST',input,purchaserCookie);assert.equal(partial.status,200,JSON.stringify(partial.data));
 assert.equal(partial.data.outletStock.find(b=>b.outlet_id==='brigade' && b.item_id===item.id).quantity,quantity+8);assert.equal(partial.data.purchase_orders.find(p=>p.id===po.id).status,'Partially Received');
 assert.equal(partial.data.stockHistory.find(m=>m.operation_id===input.operationId).total_cost_minor,10000);
 assert.ok((await request('state')).data.operationRecords.some(n=>n.kind==='notification' && n.sourceId===po.id && n.message.includes('Quality issues')));
 const repeat=await request('purchase-orders/receive','POST',input,purchaserCookie);assert.equal(repeat.status,200);assert.equal(repeat.data.revision,partial.data.revision);
 const over={...input,revision:partial.data.revision,operationId:crypto.randomUUID(),lines:[{itemId:item.id,receivedQuantity:5,rejectedQuantity:0,unitPrice:10}]};assert.equal((await request('purchase-orders/receive','POST',over,purchaserCookie)).status,400);assert.equal((await request('state')).data.revision,partial.data.revision);
 const complete={...over,lines:[{itemId:item.id,receivedQuantity:2,rejectedQuantity:0,unitPrice:13}]};
 const finished=await request('purchase-orders/receive','POST',complete,purchaserCookie);assert.equal(finished.status,200,JSON.stringify(finished.data));assert.equal(finished.data.purchase_orders.find(p=>p.id===po.id).status,'Received');assert.equal(finished.data.outletStock.find(b=>b.outlet_id==='brigade' && b.item_id===item.id).quantity,quantity+10);
});

test('admin cancellation is atomic, audited, and blocks receiving', async () => {
    const state = (await request('state')).data;
    const item = state.items.find(i => i.active !== false);
    const vendor = state.vendors.find(v => v.name === item.vendor);
    const orders = ['PO-CANCEL-1', 'PO-CANCEL-2'].map(poNumber => ({
        id: crypto.randomUUID(), poNumber, outletId: 'brigade', vendorId: vendor.id,
        status: 'PO Raised', items: [{ itemId: item.id, itemName: item.name, qty: 10 }],
    }));
    const saved = await save(orders.map(po => ({ entity: 'purchase_orders', key: po.id, value: po })));
    assert.equal(saved.status, 200);
    const before = saved.data;
    const input = {
        poNumbers: orders.map(po => po.poNumber), reason: 'Raised by mistake',
        revision: before.revision, operationId: crypto.randomUUID(),
    };
    const cancel = (body, cookie) => request('purchase-orders/cancel', 'POST', body, cookie);
    assert.equal((await cancel(input, purchaserCookie)).status, 403);
    assert.equal((await cancel({ ...input, poNumbers: [...input.poNumbers, 'PO-MISSING'] })).status, 404);
    assert.equal((await cancel({ ...input, poNumbers: [...input.poNumbers, 'PO-QUALITY-TEST'] })).status, 409);
    assert.equal((await request('state')).data.revision, before.revision);

    const result = await cancel(input);
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.deepEqual(result.data.outletStock, before.outletStock);
    assert.deepEqual(result.data.stockHistory, before.stockHistory);
    for (const order of orders) {
        const cancelled = result.data.purchase_orders.find(po => po.id === order.id);
        assert.equal(cancelled.status, 'Cancelled');
        assert.equal(cancelled.cancelledBy, adminId);
        assert.equal(cancelled.cancellationReason, input.reason);
        assert.deepEqual(cancelled.items, order.items);
        const audit = await db.prepare("SELECT actor_id FROM audit_events WHERE entity_id=? AND action='cancel'").bind(order.id).first();
        assert.equal(audit.actor_id, adminId);
    }
    assert.equal((await cancel(input)).data.revision, result.data.revision);
    const receive = await request('purchase-orders/receive', 'POST', {
        poId: orders[0].id, revision: result.data.revision, operationId: crypto.randomUUID(),
    }, purchaserCookie);
    assert.equal(receive.status, 409);
    const original = before.purchase_orders.find(po => po.id === orders[0].id);
    assert.equal((await save([{ entity: 'purchase_orders', key: original.id, value: original }])).status, 409);
});

test('consolidated distribution enforces notes, shared stock, request links and retry safety',async()=>{
 const ok=async promise=>{const r=await promise;assert.equal(r.status,200,JSON.stringify(r.data));return r.data;};
 const cmd=async(path,input,cookie=adminCookie)=>request(path,'POST',{...input,operationId:crypto.randomUUID(),revision:(await request('state')).data.revision},cookie);
 const state=(await request('state')).data,item=state.items.find(i=>i.active!==false),id=crypto.randomUUID();
 const indent={id,indentNumber:'REQ-DISTRIBUTION-'+Date.now(),outletId:'brigade',status:'Pending Approval',items:[{itemId:item.id,originalQty:7,revisedQty:7,cuisineBreakdown:[{cuisine:'Indian',qty:3},{cuisine:'Chinese',qty:4}]}]};
 const sources=[{id:crypto.randomUUID(),itemId:item.id,itemName:item.name,outletId:'brigade',cuisine:'Indian',qty:3,status:'Consolidated',indentId:id},{id:crypto.randomUUID(),itemId:item.id,itemName:item.name,outletId:'brigade',cuisine:'Chinese',qty:4,status:'Consolidated',indentId:id}];
 await ok(save([{entity:'indents',key:id,value:indent},...sources.map(value=>({entity:'requests',key:value.id,value}))]));await ok(cmd('indents/approve',{indentId:id}));await ok(cmd('stock/adjust',{outletId:'brigade',itemId:item.id,quantity:6,reason:'Set test availability'}));
 const lines=[{requestId:sources[0].id,quantity:3},{requestId:sources[1].id,quantity:4}];const before=(await request('state')).data;
 assert.equal((await cmd('operations/distribution/issue',{indentId:id,lines})).status,409);assert.equal((await request('state')).data.revision,before.revision);
 lines[1].quantity=3;assert.equal((await cmd('operations/distribution/issue',{indentId:id,lines})).status,400);
 lines[1].comment='Limited available stock';const input={indentId:id,lines,operationId:crypto.randomUUID(),revision:before.revision};
 const issued=await ok(request('operations/distribution/issue','POST',input,purchaserCookie));assert.equal(issued.outletStock.find(b=>b.item_id===item.id && b.outlet_id==='brigade').quantity,0);
 const deliveries=issued.operationRecords.filter(d=>d.kind==='delivery' && sources.some(r=>r.id===d.requestId));assert.equal(deliveries.length,2);assert.equal(deliveries.find(d=>d.requestId===sources[1].id).issueComment,'Limited available stock');
 const retry=await ok(request('operations/distribution/issue','POST',input,purchaserCookie));assert.equal(retry.revision,issued.revision);
 assert.equal((await cmd('operations/distribution/issue',{indentId:id,lines},chefCookie)).status,403);
});

test('daily cuisine issues group recorded costs and quantities within one IST day',async()=>{
 const {items}= (await request('state')).data;
 const outletId='report-test';
 assert.equal((await save([{entity:'outlets',key:outletId,value:{id:outletId,name:'Report Outlet'}}])).status,200);
 const movement=(time,cuisine,delta,unitCost,totalCost,kind='distribute',outlet=outletId)=>db.prepare(`
   INSERT INTO outlet_stock_history (id,operation_id,item_id,outlet_id,delta,quantity,kind,cuisine,item_name,unit,actor_name,created_at,unit_cost_minor,total_cost_minor)
   VALUES (?,?,?,?,?,0,?,?,?,?,?,?,?,?)`).bind(crypto.randomUUID(),'report-test',items[0].id,outlet,delta,kind,cuisine,'Report Rice','kg','Admin',time,unitCost,totalCost);
 await db.batch([
   movement('2026-01-17T18:29:59.999Z','Indian',-10,200,2000),
   movement('2026-01-17T18:30:00.000Z','Indian',-1.5,200,300),
   movement('2026-01-18T12:00:00.000Z','Indian',-2,200,400),
   movement('2026-01-18T13:00:00.000Z','Indian',-1,250,250),
   movement('2026-01-18T14:00:00.000Z','Chinese',-2,null,null),
   movement('2026-01-18T15:00:00.000Z','Chinese',-4,0,0),
   movement('2026-01-18T16:00:00.000Z','Chinese',2,200,400,'return'),
   movement('2026-01-18T17:00:00.000Z','Chinese',-1,300,300,'distribute','brigade'),
   movement('2026-01-18T18:30:00.000Z','Indian',-10,200,2000),
 ]);
 const url=`stock/cuisine-issues?day=2026-01-18&outlet=${outletId}`;
 for(const cookie of [chefCookie,supervisorCookie,purchaserCookie]) assert.equal((await request(url,'GET',undefined,cookie)).status,403);
 const result=await request(url);
 assert.equal(result.status,200,JSON.stringify(result.data));
 assert.equal(result.data.day,'2026-01-18');
 assert.deepEqual(result.data.rows.map(r=>[r.cuisine,r.outlet,r.itemName,r.quantity,r.unitCostMinor,r.totalCostMinor,r.unpricedIssues]),[
   ['Chinese','Report Outlet','Report Rice',2,null,null,1],
   ['Chinese','Report Outlet','Report Rice',4,0,0,0],
   ['Indian','Report Outlet','Report Rice',3.5,200,700,0],
   ['Indian','Report Outlet','Report Rice',1,250,250,0],
 ]);
 assert.equal((await request(url+'&cuisine=Indian')).data.rows.length,2);
 assert.equal((await request('stock/cuisine-issues?day=2026-01-18&cuisine=Chinese')).data.rows.length,3);
 assert.equal((await request('stock/cuisine-issues?day=2026-99-99')).status,400);
});

test('price history routes restrict roles and use receipt records for both purchase flows',async()=>{
 const pagedResponse=await mf.dispatchFetch(origin+'/api/prices?from=2020-01-01&to=2099-12-31',{headers:{...authHeaders(adminCookie),'X-NCHEF-Workspace':'paged'}});
 assert.equal(pagedResponse.status,200);
 const pagedReport=await pagedResponse.json();assert.ok(pagedReport.items.every(i=>Number.isInteger(i.receiptCount)));
 assert.equal(pagedReport.from,'2020-01-01');assert.equal(pagedReport.historyPaged,undefined);
 assert.equal((await request('prices','GET',undefined,chefCookie)).status,403);
 assert.equal((await request('prices/item?item=item_01','GET',undefined,supervisorCookie)).status,403);
 assert.equal((await request('prices?outlet=cafe','GET',undefined,purchaserCookie)).status,403);
 const query='from=2020-01-01&to=2099-12-31';
 const overview=await request('prices?'+query,'GET',undefined,purchaserCookie);
 assert.equal(overview.status,200,JSON.stringify(overview.data));
 const item=overview.data.items.find(i=>i.receiptCount>0);assert.ok(item);
 const detail=await request('prices/item?'+query+'&item='+item.id,'GET',undefined,purchaserCookie);
 assert.equal(detail.status,200,JSON.stringify(detail.data));assert.equal(detail.data.item.receiptCount,item.receiptCount);
 const expected=await db.prepare("SELECT count(*) n FROM outlet_stock_history WHERE item_id=? AND outlet_id='brigade' AND kind='receipt' AND delta>0 AND unit_cost_minor IS NOT NULL").bind(item.id).first();
 assert.equal(item.receiptCount,expected.n);
 assert.equal((await request('prices/item?'+query+'&item=missing')).status,404);
});

test('admin and purchaser correct entered prices with audit, scope, validation and retry protection',async()=>{
 const state=(await request('state')).data,item=state.items.find(i=>i.active!==false);
 const cmd=async(path,input,cookie=adminCookie)=>request(path,'POST',{...input,operationId:crypto.randomUUID(),revision:(await request('state')).data.revision},cookie);
 const receive=async(unitPrice,outletId='brigade',kind='receipt')=>{
   const result=await cmd('stock/'+kind,{itemId:item.id,outletId,vendor:item.vendor,vendorBillType:'cash',quantity:2.5,unitPrice});
   assert.equal(result.status,200,JSON.stringify(result.data));
   return result.data.stockHistory.find(m=>m.item_id===item.id && m.outlet_id===outletId && m.unit_cost_minor===unitPrice*100 && m.kind===kind);
 };
 const old=await receive(10),latest=await receive(20),other=await receive(30,'cafe');
 const correction={historyId:latest.id,unitPrice:21.25,expectedUnitCostMinor:2000,reason:'Invoice price correction'};
 for(const cookie of [chefCookie,supervisorCookie])assert.equal((await cmd('stock/price',correction,cookie)).status,403);
 assert.equal((await cmd('stock/price',{...correction,historyId:other.id,expectedUnitCostMinor:3000},purchaserCookie)).status,403);
 for(const invalid of [{unitPrice:-1},{unitPrice:1.234},{unitPrice:'12'},{reason:''},{expectedUnitCostMinor:999}]) {
   const result=await cmd('stock/price',{...correction,...invalid},purchaserCookie);
   assert.equal(result.status,invalid.expectedUnitCostMinor?409:400,JSON.stringify(result.data));
 }
 const before=(await request('state')).data;
 const input={...correction,revision:before.revision,operationId:crypto.randomUUID()};
 const result=await request('stock/price','POST',input,purchaserCookie);
 assert.equal(result.status,200,JSON.stringify(result.data));
 const edited=result.data.stockHistory.find(m=>m.id===latest.id);
 assert.equal(edited.unit_cost_minor,2125);assert.equal(edited.total_cost_minor,5313);
 assert.equal(edited.delta,latest.delta);assert.equal(edited.created_at,latest.created_at);
 const balance=s=>s.outletStock.find(b=>b.item_id===item.id && b.outlet_id==='brigade');
 assert.equal(balance(result.data).unit_cost_minor,2125);assert.equal(balance(result.data).quantity,balance(before).quantity);
 assert.equal((await request('state')).data.stockHistory.length,before.stockHistory.length);
 const audit=await db.prepare("SELECT * FROM audit_events WHERE action='price_correction' AND entity_id=?").bind(latest.id).first();
 assert.ok(audit);assert.equal(audit.actor_id,state.users.find(u=>u.username==='purchaser_test').id);
 const details=JSON.parse(audit.details_json);assert.equal(details.previousUnitCostMinor,2000);assert.equal(details.unitCostMinor,2125);assert.equal(details.reason,correction.reason);
 const retry=await request('stock/price','POST',input,purchaserCookie);assert.equal(retry.status,200);assert.equal(retry.data.revision,result.data.revision);
 assert.equal((await request('stock/price','POST',{...input,operationId:crypto.randomUUID()})).status,409);
 const older=await cmd('stock/price',{...correction,historyId:old.id,expectedUnitCostMinor:1000,unitPrice:0});
 assert.equal(older.status,200,JSON.stringify(older.data));assert.equal(balance(older.data).unit_cost_minor,2125);
 assert.equal(older.data.stockHistory.find(m=>m.id===old.id).total_cost_minor,0);
 const report=await request('prices/item?from=2020-01-01&to=2099-12-31&outlet=brigade&item='+item.id);
 assert.equal(report.status,200);assert.equal(report.data.rows.find(m=>m.id===latest.id).unit_cost_minor,2125);
 const opening=await receive(5,'cafe','opening');
 const correctedOpening=await cmd('stock/price',{...correction,historyId:opening.id,expectedUnitCostMinor:500,unitPrice:6});
 assert.equal(correctedOpening.status,200);assert.equal(correctedOpening.data.outletStock.find(b=>b.item_id===item.id && b.outlet_id==='cafe').unit_cost_minor,3000);
 await assert.rejects(()=>db.prepare('UPDATE outlet_stock_history SET delta=99 WHERE id=?').bind(latest.id).run(),/History is append only/);
 await assert.rejects(()=>db.prepare('DELETE FROM outlet_stock_history WHERE id=?').bind(latest.id).run(),/History is append only/);
 await assert.rejects(()=>db.prepare('UPDATE outlet_stock_history SET unit_cost_minor=1,total_cost_minor=3 WHERE id=?').bind(latest.id).run(),/audited command/);
 const unused=state.items.find(i=>i.active!==false && !before.stockHistory.some(m=>m.item_id===i.id && ['receipt','opening'].includes(m.kind) && m.unit_cost_minor!==null));
 assert.ok(unused);
 const added=await cmd('stock/opening',{itemId:unused.id,outletId:'brigade',quantity:3,unitPrice:7});assert.equal(added.status,200);
 const first=added.data.stockHistory.find(m=>m.item_id===unused.id && m.kind==='opening');
 const initial=await cmd('stock/price',{...correction,historyId:first.id,unitPrice:8,expectedUnitCostMinor:700},purchaserCookie);
 assert.equal(initial.status,200);assert.equal(initial.data.outletStock.find(b=>b.item_id===unused.id && b.outlet_id==='brigade').unit_cost_minor,800);
 const pagedResponse=await mf.dispatchFetch(origin+'/api/stock/price',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',...authHeaders(purchaserCookie),'X-NCHEF-Workspace':'paged','X-NCHEF-Client-Release':testReleaseCommit},body:JSON.stringify({...correction,historyId:first.id,unitPrice:9,expectedUnitCostMinor:800,revision:initial.data.revision,operationId:crypto.randomUUID()})});
 const paged=await pagedResponse.json();assert.equal(pagedResponse.status,200,JSON.stringify(paged));assert.equal(paged.historyPaged,true);assert.equal(paged.stockHistory.length,0);
 assert.equal(paged.outletStock.find(b=>b.item_id===unused.id && b.outlet_id==='brigade').unit_cost_minor,900);
});

test('available-stock price menu updates valuation with zero movement and can be disabled',async()=>{
 const cmd=async(path,input,cookie=adminCookie)=>request(path,'POST',{...input,operationId:crypto.randomUUID(),revision:(await request('state')).data.revision},cookie);
 const start=(await request('state')).data,item=start.items.find(i=>i.active!==false);
 assert.equal(start.features.stockPriceEditing,true);
 const adjusted=await cmd('stock/adjust',{itemId:item.id,outletId:'brigade',quantity:9.5,reason:'Verify available stock price editing'});assert.equal(adjusted.status,200);
 const before=(await request('state')).data;
 const balance=s=>s.outletStock.find(b=>b.item_id===item.id && b.outlet_id==='brigade');
 const details={itemId:item.id,outletId:'brigade',unitPrice:17.25,reason:'Correct current stock valuation',expectedQuantity:9.5,expectedUnitCostMinor:balance(before).unit_cost_minor};
 for(const cookie of [chefCookie,supervisorCookie])assert.equal((await cmd('stock/current-price',details,cookie)).status,403);
 assert.equal((await cmd('stock/current-price',{...details,outletId:'cafe'},purchaserCookie)).status,403);
 const input={...details,operationId:crypto.randomUUID(),revision:before.revision};
 const saved=await request('stock/current-price','POST',input,purchaserCookie);assert.equal(saved.status,200,JSON.stringify(saved.data));
 assert.equal(balance(saved.data).quantity,9.5);assert.equal(balance(saved.data).unit_cost_minor,1725);
 const after=(await request('state')).data;
 const movement=after.stockHistory.find(m=>m.operation_id===input.operationId);
 assert.equal(movement.kind,'price');assert.equal(movement.delta,0);assert.equal(movement.quantity,9.5);assert.equal(movement.total_cost_minor,0);
 assert.deepEqual(after.stockHistory.filter(m=>m.id!==movement.id),before.stockHistory);
 const audit=await db.prepare("SELECT details_json,actor_id FROM audit_events WHERE action='stock_price_update' AND entity_id=? ORDER BY rowid DESC LIMIT 1").bind(item.id).first();
 assert.equal(audit.actor_id,start.users.find(u=>u.username==='purchaser_test').id);
 const changes=JSON.parse(audit.details_json);assert.equal(changes.previousUnitCostMinor,details.expectedUnitCostMinor);assert.equal(changes.unitCostMinor,1725);assert.equal(changes.stockValueMinor,16388);
 const retry=await request('stock/current-price','POST',input,purchaserCookie);assert.equal(retry.status,200);assert.equal(retry.data.revision,saved.data.revision);
 assert.equal((await cmd('stock/current-price',{...details,expectedUnitCostMinor:1725,expectedQuantity:9})).status,409);
 const old=after.stockHistory.find(m=>m.item_id===item.id && m.outlet_id==='brigade' && m.kind==='receipt' && m.delta>0);
 assert.ok(old);
 const historical=await cmd('stock/price',{historyId:old.id,unitPrice:12,reason:'Correct historical invoice',expectedUnitCostMinor:old.unit_cost_minor});assert.equal(historical.status,200);assert.equal(balance(historical.data).unit_cost_minor,1725);
 const received=await cmd('stock/receipt',{itemId:item.id,outletId:'brigade',quantity:1,vendor:item.vendor,vendorBillType:'cash',unitPrice:25});assert.equal(received.status,200);assert.equal(balance(received.data).unit_cost_minor,2500);
 const current=(await request('state')).data;
 const worker=(await import('../worker/index.mjs')).default;
 const disabledEnv={DB:db,NCHEF_STOCK_PRICE_EDITING:'disabled',NCHEF_RELEASE_COMMIT:testReleaseCommit};
 const disabledState=await worker.fetch(new Request(origin+'/api/state',{headers:{...authHeaders(adminCookie),'X-NCHEF-Workspace':'paged'}}),disabledEnv);
 assert.equal(disabledState.status,200);assert.equal((await disabledState.json()).features.stockPriceEditing,false);
 for(const path of ['stock/current-price','stock/price']){
  const response=await worker.fetch(new Request(origin+'/api/'+path,{method:'POST',headers:{Origin:origin,...authHeaders(adminCookie),'Content-Type':'application/json','X-NCHEF-Client-Release':testReleaseCommit},body:JSON.stringify({...details,operationId:crypto.randomUUID(),revision:current.revision})}),disabledEnv);
  assert.equal(response.status,404);
 }
 const final=(await request('state')).data;assert.equal(final.revision,current.revision);assert.deepEqual(final.outletStock,current.outletStock);
});

test('concurrent stock adjustments reject the stale writer and a replay creates no extra movement', async () => {
    const before = (await request('state')).data;
    const item = before.items.find(item => item.active !== false);
    const outletId = 'brigade';
    const startingQuantity = before.outletStock.find(row => row.item_id === item.id && row.outlet_id === outletId)?.quantity || 0;
    const requests = [adminCookie, purchaserCookie].map((cookie, index) => ({
        cookie,
        input: {
            itemId: item.id, outletId, quantity: startingQuantity + index + 1,
            reason: 'Concurrent physical count', revision: before.revision, operationId: crypto.randomUUID(),
        },
    }));
    const submit = ({ cookie, input }) => request('stock/adjust', 'POST', input, cookie);
    const results = await Promise.all(requests.map(submit));
    assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
    const winner = requests[results.findIndex(result => result.status === 200)];
    const replay = await submit(winner);
    assert.equal(replay.status, 200);
    const after = (await request('state')).data;
    assert.equal(after.revision, before.revision + 1);
    assert.equal(after.outletStock.find(row => row.item_id === item.id && row.outlet_id === outletId).quantity, winner.input.quantity);
    const movements = after.stockHistory.filter(row => requests.some(entry => entry.input.operationId === row.operation_id));
    assert.deepEqual(movements.map(row => row.operation_id), [winner.input.operationId]);
});

test('bulk stock receipt requires Cash or Credit and keeps the submitted type through approval', async () => {
    const state = (await request('state')).data;
    const item = state.items.find(item => item.active !== false);
    const outlet = state.outlets.find(outlet => outlet.id === 'brigade');
    const csv = quantity => [
        ['Outlet Name', 'Item', 'Unit', 'Quantity', 'Unit Price'],
        [outlet.name, item.name, item.unit, quantity, 17]
    ].map(row => row.map(cell => '"' + String(cell).replaceAll('"', '""') + '"').join(',')).join('\n');
    const submit = (path, input, cookie) => request('stock/bulk-receipt' + path, 'POST',
        { revision: state.revision, operationId: crypto.randomUUID(), ...input }, cookie);

    assert.equal((await submit('', { csv: csv(41) })).status, 400);
    assert.equal((await submit('/request', { csv: csv(42), vendorBillType: 'invalid' }, purchaserCookie)).status, 400);

    const direct = await submit('', { csv: csv(41), vendorBillType: 'cash' });
    assert.equal(direct.status, 200, JSON.stringify(direct.data));
    const requested = await submit('/request', { revision: direct.data.revision, csv: csv(42), vendorBillType: 'credit' }, purchaserCookie);
    assert.equal(requested.status, 200, JSON.stringify(requested.data));
    const pending = (await request('state')).data.operationRecords.find(row => row.batchId === requested.data.batchSummary.batchId);
    assert.equal(pending.vendorBillType, 'credit');

    const recheck={id:pending.id,reason:'Verify the invoice quantity',revision:requested.data.revision,operationId:crypto.randomUUID()};
    assert.equal((await request('operations/bulk-receipts/request-recheck','POST',recheck,purchaserCookie)).status,403);
    const returned=await request('operations/bulk-receipts/request-recheck','POST',recheck);
    assert.equal(returned.status,200,JSON.stringify(returned.data));
    assert.deepEqual(returned.data.outletStock.filter(row=>row.outlet_id===outlet.id),requested.data.outletStock);
    assert.equal((await submit('/resolve',{revision:returned.data.revision,requestId:pending.id,approve:true})).status,409);
    const batch={revision:returned.data.revision,requestId:pending.id,csv:csv(43),vendorBillType:'credit'};
    assert.equal((await submit('/request',batch)).status,403);
    const resubmitted=await submit('/request',batch,purchaserCookie);
    assert.equal(resubmitted.status,200,JSON.stringify(resubmitted.data));
    assert.equal(resubmitted.data.batchSummary.batchId,pending.batchId);
    assert.equal(resubmitted.data.operationRecords.find(r=>r.eventType==='bulk_receipt_recheck_requested' && r.sourceId===pending.id).read,true);
    const approved = await submit('/resolve', { revision: resubmitted.data.revision, requestId: pending.id, approve: true, vendorBillType: 'cash' });
    assert.equal(approved.status, 200, JSON.stringify(approved.data));
    const history = approved.data.stockHistory;
    assert.equal(history.find(row => row.reason.includes(direct.data.batchSummary.batchId)).vendor_bill_type, 'cash');
    assert.equal(history.find(row => row.reason.includes(pending.batchId)).vendor_bill_type, 'credit');
    assert.equal(history.find(row => row.reason.includes(pending.batchId)).delta,43);
});
