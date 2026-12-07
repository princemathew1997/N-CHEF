import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
await import('../js/inventory-tools.js');
function setup(user, outlets) {
    const cache=new Map();
    const context={window:{},currentUser:user,currentStoreView:'',outletsData:outlets,InventoryTools:globalThis.InventoryTools,document:{},localStorage:{getItem:key=>cache.get(key),setItem:(key,value)=>cache.set(key,value)}};
    runInNewContext(readFileSync('js/inventory-ui.js','utf8'),context);
    return {context,selection:context.window.OutletSelection,cache};
}
test('single-outlet supervisor gets a fixed field with an allowed submitted value',()=>{
    const {selection}=setup({id:'sup',role:'supervisor',assignedLocations:['brigade']},[{id:'cafe',name:'Cafe'},{id:'brigade',name:'Brigade'}]);
    const markup=selection.markup();
    assert.match(markup,/type="hidden" name="outletId" value="brigade"/);
    assert.doesNotMatch(markup,/<select|Cafe/);
    assert.equal(selection.choose('cafe'),'brigade');
});
test('outlet cache is isolated by user and checked after assignments change',()=>{
    const {context,selection,cache}=setup({id:'admin',role:'admin',assignedLocations:['all']},[{id:'cafe',name:'Cafe'},{id:'brigade',name:'Brigade'}]);
    selection.restore();selection.choose('brigade');assert.equal(cache.get('nchef_outlet_admin'),'brigade');
    context.currentUser={id:'sup',role:'supervisor',assignedLocations:['cafe']};
    assert.equal(selection.restore(),'cafe');
    context.currentUser={id:'admin',role:'admin',assignedLocations:['all']};assert.equal(selection.restore(),'brigade');
    context.outletsData=[{id:'cafe',name:'Cafe'}];assert.equal(selection.restore(),'cafe');
});
test('executive chef cannot open admin-only catalog through a saved route',()=>{
    const calls=[];
    const context={window:{switchToView:view=>calls.push(view)},InventoryTools:globalThis.InventoryTools,document:{addEventListener(){}},currentUser:{role:'executive_chef'}};
    runInNewContext(readFileSync('js/stock-actions.js','utf8'),context);
    assert.equal(context.window.showInventoryView('inventory:catalog'),true);
    assert.deepEqual(calls,['viewMasterOrders']);
});

test('distribution explains shared outlet stock and clears the warning at the stock limit',()=>{
    const outlets=[{id:'kalpetta',name:'Kalpetta'}];
    const {context,selection}=setup({id:'p',role:'purchaser',assignedLocations:['kalpetta']},outlets);
    const order={id:'order',indentNumber:'REQ-TEST',outletId:'kalpetta',status:'Approved'};
    const atta={id:'atta',name:'Atta',unit:'kg'};
    const request={indentId:order.id,itemId:atta.id,status:'Approved'};
    const input=value=>({value,setCustomValidity(message){this.validationMessage=message;}});
    const first=input('15'),second=input('3'),note=input('Partial issue'),status={};
    const form={
        elements:{quantity_0:first,quantity_1:second,comment_0:input(''),comment_1:note},
        querySelector:()=>status
    };
    const target={querySelector:()=>form};
    const content={querySelector:selector=>selector==='#orderDistributionLines'?target:{}};
    const panel={classList:{remove(){}},querySelector:selector=>selector==='#inventoryContent'?content:null};
    Object.assign(context,{
        OutletSelection:selection,
        indentsData:[order],masterItemsData:[atta],createItemPicker(){},
        committedState:{
            indents:[order],outletStock:[{outlet_id:order.outletId,item_id:atta.id,quantity:18}],
            requests:[{...request,id:'r1',cuisine:'Porota',qty:15},{...request,id:'r2',cuisine:'Indian',qty:4}]
        },
        document:{
            addEventListener(event,callback){if(event==='DOMContentLoaded')callback();},
            createElement:()=>panel,querySelectorAll:()=>[],
            getElementById:()=>({parentElement:{append(){}}})
        }
    });
    runInNewContext(readFileSync('js/stock-actions.js','utf8'),context);
    context.window.showInventoryView('inventory:distribute');
    assert.match(target.innerHTML,/18<br><small>Shared across 2 lines<\/small>/);
    assert.equal(first.validationMessage,'');
    assert.equal(second.validationMessage,'');
    second.value='4';
    form.oninput();
    const shortage='Total issue for Atta is 19 kg across the order. Outlet stock is 18 kg.';
    assert.equal(first.validationMessage,shortage);
    assert.equal(second.validationMessage,shortage);
    assert.equal(status.textContent,shortage);
    second.value='3';
    form.oninput();
    assert.equal(first.validationMessage,'');
    assert.equal(second.validationMessage,'');
    assert.equal(status.textContent,'');
    assert.equal(note.required,true);
    context.committedState.outletStock[0].quantity=18.1236;
    context.window.showInventoryView('inventory:distribute');
    const value=target.innerHTML.match(/name="quantity_1"[^>]*value="([^"]+)"/)[1];
    assert.ok(Math.abs(Number(value)-3.1236)<1e-8);
});
