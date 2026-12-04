// Paginated operational queues. History stays on the server until requested.
(() => {
    const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    const table=(headers,rows)=>`<div class="table-container"><table><thead><tr>${headers.map(h=>`<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.length?rows.map(row=>`<tr>${row.map(cell=>`<td>${cell}</td>`).join('')}</tr>`).join(''):`<tr><td colspan="${headers.length}">No records match these filters.</td></tr>`}</tbody></table></div>`;
    const options=(rows,label=r=>r.name,value=r=>r.id)=>rows.map(r=>`<option value="${esc(value(r))}">${esc(label(r))}</option>`).join('');
    const outletName=id=>outletsData.find(o=>o.id===id)?.name || id;
    const person=id=>usersData.find(u=>u.id===id)?.name || 'Earlier account';
    const today=()=>InventoryTools.day();
    const money=value=>value==null?'—':(value/100).toLocaleString('en-IN',{style:'currency',currency:'INR'});
    const rows=new Map();
    let owner=null,deliveryFilters,historyFilters,cuisineIssueFilters,deliveryRender=0,historyRender=0;
    let refreshDeliveries;
    function resetOwner(){
        if(owner===currentUser.id)return;
        owner=currentUser.id;rows.clear();
        deliveryFilters={view:'attention',outlet:'',cuisine:'',status:'',item:'',order:'',from:'',to:''};
        historyFilters={outlet:'',item:'',vendor:'',type:'',person:'',from:today(),to:today()};
        cuisineIssueFilters={day:today(),outlet:'',cuisine:''};
    }
    function outletControl(){
        const outlets=OutletSelection.allowed();
        return outlets.length===1?`<span class="fixed-outlet">${esc(outlets[0].name)}</span>`:`<label>Outlet<select name="outlet"><option value="">All assigned outlets</option>${options(outlets)}</select></label>`;
    }
    function query(filters,cursor){const params=new URLSearchParams({...filters,limit:25});if(cursor)params.set('cursor',cursor);return params;}
    function filterValues(form,filters){for(const [key,value] of new FormData(form))filters[key]=value;}
    function age(when){const hours=Math.max(0,Math.floor((Date.now()-Date.parse(when))/3600000));return hours>=24?`${Math.floor(hours/24)}d ${hours%24}h`:`${hours}h`;}
    function dispatchCard(dispatch,chef){
        return `<section class="approval-request-card operations-card dispatch-card" data-dispatch="${esc(dispatch.dispatchId)}">
          <header class="approval-request-header"><div><small>${dispatch.earlierDelivery?'Earlier delivery':'Dispatch'}</small>
          <h3>${esc(outletName(dispatch.outletId))} / ${esc(dispatch.cuisine)}</h3>
          <p>${esc(InventoryTools.timestamp(dispatch.createdAt))} · ${dispatch.itemCount} item(s)</p>
          <p>Issued by ${esc(dispatch.issuedByName || person(dispatch.issuedBy))} · Recipient: ${dispatch.recipientId?esc(dispatch.recipientName || person(dispatch.recipientId)):'Assigned Cuisine Heads'}</p>
          ${dispatch.orderRef?`<p>Order: ${esc(dispatch.orderRef)}</p>`:''}</div><div>
          ${dispatch.awaiting?`<p>${dispatch.awaiting} awaiting</p>`:''}
          ${dispatch.awaiting || dispatch.issues?`<p>Waiting ${esc(age(dispatch.createdAt))}</p>`:''}
          ${dispatch.issues?`<p class="queue-issue">${dispatch.issues} issue(s) to resolve</p>`:''}
          ${!dispatch.awaiting && !dispatch.issues?'<span class="status ok">Completed</span>':''}</div></header>
          <div class="approval-request-actions"><button type="button" class="btn btn-outline" data-expand-dispatch="${esc(dispatch.dispatchId)}" aria-expanded="false">View items (${dispatch.itemCount})</button>
          ${chef && dispatch.awaiting?`<button type="button" class="btn btn-primary" data-action="accept-dispatch" data-id="${esc(dispatch.dispatchId)}">Accept all remaining (${dispatch.awaiting})</button>`:''}</div>
          <div class="dispatch-items hidden"></div></section>`;
    }
    function pager(container,hasPrevious,next,onPrevious,onNext){
        container.innerHTML=`<button type="button" class="btn btn-outline" data-prev ${hasPrevious?'':'disabled'}>Previous</button><button type="button" class="btn btn-outline" data-next ${next?'':'disabled'}>Next</button>`;
        if(hasPrevious)container.querySelector('[data-prev]').onclick=onPrevious;
        if(next)container.querySelector('[data-next]').onclick=onNext;
    }
    function disablePager(container){
        container.querySelectorAll('button').forEach(button=>{button.disabled=true;});
    }
    async function allDispatchRows(dispatch){
        let cursor=null;const result=[];
        do{const page=await apiRequest('dispatches/items?'+new URLSearchParams({dispatch,limit:100,...(cursor?{cursor}:{})}));result.push(...page.rows);cursor=page.nextCursor;}while(cursor);
        return result;
    }
    async function renderDeliveries(content){
        resetOwner();const filters=deliveryFilters,renderId=++deliveryRender;let cursor=null,previous=[],generation=0;
        const chef=currentUser.role==='cuisine_head';
        content.innerHTML=`<div class="queue-counts" aria-live="polite"></div><div class="purchase-order-tabs">${[['attention','Needs attention'],['today','Today'],chef?['received','Received']:['history','History']].map(([value,label])=>`<button type="button" class="btn ${filters.view===value?'btn-primary':'btn-outline'}" data-queue-view="${value}">${label}</button>`).join('')}</div><details class="queue-filter-panel"><summary>Filters</summary><form class="queue-filters">${outletControl()}<label>Cuisine<select name="cuisine"><option value="">All assigned cuisines</option>${options(cuisinesData.filter(c=>!chef || (currentUser.assignedSections || currentUser.assignedCuisines || []).includes(c.name)),c=>c.name,c=>c.name)}</select></label><label>Status<select name="status"><option value="">All statuses</option>${options(['Issued','Issue reported','Received','Resolved'],r=>r,r=>r)}</select></label><label>Item<div data-queue-item></div></label><label>Order reference<input name="order" placeholder="Order / request reference"></label><label>From (IST)<input type="date" name="from"></label><label>To (IST)<input type="date" name="to"></label><button type="submit" class="btn btn-outline">Apply filters</button></form></details><p class="text-muted">${chef?'Find confirmed quantities under Received. Report issues item by item, then accept the remaining items in that delivery.':'Follow up on awaiting confirmations and resolve reported issues.'} Needs attention includes unfinished deliveries from earlier days. Counts cover your assigned scope.</p><div data-dispatch-cards aria-live="polite"></div><div class="queue-pager"></div>`;
        const form=content.querySelector('form'),cards=content.querySelector('[data-dispatch-cards]');
        const controls=content.querySelector('.queue-pager');
        content.querySelector('summary').textContent='Filters'+(Object.entries(filters).some(([key,value])=>key!=='view' && value)?' (applied)':'');
        for(const [name,value] of Object.entries(filters))if(form.elements[name])form.elements[name].value=value;
        createItemPicker(form.querySelector('[data-queue-item]'),masterItemsData,{optional:true,selected:filters.item,onChange:value=>filters.item=value});
        async function load(){
            const expanded=[...cards.querySelectorAll('.dispatch-items:not(.hidden)')].map(node=>node.closest('[data-dispatch]').dataset.dispatch);
            const token=++generation;cards.textContent='Loading deliveries…';
            disablePager(controls);
            try{
                const result=await apiRequest('dispatches?'+query(filters,cursor));if(token!==generation || renderId!==deliveryRender || !content.isConnected)return;
                const c=result.counts;
                const counts=content.querySelector('.queue-counts');
                counts.innerHTML=`<button type="button" class="btn btn-outline" data-show-awaiting>Awaiting confirmation <strong>${c.awaiting}</strong> item lines</button><span>Issues to resolve <strong>${c.issues}</strong></span><span>Completed today <strong>${c.completedToday}</strong></span>`;
                counts.querySelector('[data-show-awaiting]').onclick=()=>{
                    Object.assign(filters,{view:'attention',outlet:'',cuisine:'',status:'Issued',item:'',order:'',from:'',to:''});
                    renderDeliveries(content);
                };
                const ordered=filters.view==='attention' && !chef?result.rows.slice().sort((a,b)=>Number(b.issues>0)-Number(a.issues>0)):result.rows;
                const awaitingOnPage=ordered.reduce((total,delivery)=>total+delivery.awaiting,0);
                cards.innerHTML=ordered.length
                    ? `<p class="text-muted">This page: ${ordered.length} ${ordered.length===1?'delivery':'deliveries'} · ${awaitingOnPage} ${awaitingOnPage===1?'item line':'item lines'} awaiting confirmation</p>`+ordered.map(dispatch=>dispatchCard(dispatch,chef)).join('')
                    : '<p>No deliveries match these filters.</p>';
                cards.querySelectorAll('[data-expand-dispatch]').forEach(button=>button.onclick=()=>expand(button));
                cards.querySelectorAll('[data-expand-dispatch]').forEach(button=>{if(expanded.includes(button.dataset.expandDispatch))expand(button);});
                pager(controls,previous.length,result.nextCursor,()=>{cursor=previous.pop();load();},()=>{previous.push(cursor);cursor=result.nextCursor;load();});
            }catch(error){if(token===generation && renderId===deliveryRender)cards.textContent=error.message;}
        }
        async function expand(button){
            const target=button.closest('section').querySelector('.dispatch-items');
            if(!target.classList.contains('hidden')){
                target.classList.add('hidden');
                button.setAttribute('aria-expanded','false');
                button.textContent=button.dataset.collapsedLabel;
                return;
            }
            button.dataset.collapsedLabel=button.textContent;
            button.setAttribute('aria-expanded','true');
            target.classList.remove('hidden');button.textContent='Hide items';target.textContent='Loading items…';
            let next=null;
            const loadItems=async append=>{
                try{
                    const result=await apiRequest('dispatches/items?'+new URLSearchParams({dispatch:button.dataset.expandDispatch,limit:25,...(next?{cursor:next}:{})}));
                    if(!target.isConnected || renderId!==deliveryRender)return;
                    result.rows.forEach(row=>rows.set(row.id,row));
                    const html=table(['Item','Issued / received','Status / issue','Action'],result.rows.map(d=>[esc(`${d.itemName} (${d.unit || ''})`),esc(`${d.quantity} / ${d.receivedQuantity ?? 'Awaiting'}`),esc([d.status,d.reason,d.message,d.resolutionNote,d.issueComment].filter(Boolean).join(' · ')),`${chef && d.status==='Issued'?`<button class="btn btn-outline" data-action="confirm-delivery" data-id="${esc(d.id)}">Confirm / report issue</button>`:['admin','purchaser'].includes(currentUser.role) && d.status==='Issue reported'?`<button class="btn btn-outline" data-action="resolve-delivery" data-id="${esc(d.id)}">Resolve issue</button>`:''}${d.requestId?` <button type="button" class="btn btn-outline" data-view-request="${esc(d.id)}">View request</button>`:''}${!chef?` <button type="button" class="btn btn-outline" data-view-movement="${esc(d.id)}">Stock movement</button>`:''}`]));
                    if(!append)target.innerHTML='';target.querySelector('[data-more-items]')?.remove();target.insertAdjacentHTML('beforeend',html);next=result.nextCursor;
                    if(next){const more=document.createElement('button');more.type='button';more.className='btn btn-outline';more.dataset.moreItems='';more.textContent='More items';more.onclick=()=>loadItems(true);target.append(more);}
                    target.querySelectorAll('[data-view-request]').forEach(b=>b.onclick=()=>{const d=rows.get(b.dataset.viewRequest),r=requestsData.find(r=>r.id===d.requestId);window.showUiModal({title:'Originating request',message:r?`${r.itemName} · ${r.date || InventoryTools.day(r.timestamp)} · Requested: ${r.qty} ${r.unit || ''} · Approved: ${r.approvedQuantity ?? r.revisedQty ?? r.qty} · ${r.status}`:`Request reference: ${d.requestId}`,type:'info'});});
                    target.querySelectorAll('[data-view-movement]').forEach(b=>b.onclick=()=>openStockMovement(rows.get(b.dataset.viewMovement)));
                }catch(error){target.textContent=error.message;}
            };await loadItems(false);
        }
        form.onsubmit=event=>{event.preventDefault();filterValues(form,filters);if(filters.from && filters.to && filters.from>filters.to){window.showToast('From date must be on or before To date.','warning');return;}cursor=null;previous=[];content.querySelector('.queue-filter-panel').open=false;load();};
        content.querySelectorAll('[data-queue-view]').forEach(button=>button.onclick=()=>{filters.view=button.dataset.queueView;filters.from=filters.to=filters.view==='today'?today():'';renderDeliveries(content);});
        refreshDeliveries=load;await load();
    }
    function stockMovementTable(rows){
        return table(['Date','Outlet','Item','Movement','Change','Balance','Unit','Cuisine','Vendor','Vendor bill type','Reason','Person','Unit price','Line total'],rows.map(m=>[esc(InventoryTools.timestamp(m.created_at)),esc(outletName(m.outlet_id)),esc(m.item_name),esc(m.kind==='price'?'Price update':m.kind),esc(m.delta),esc(m.quantity),esc(m.unit),esc(m.cuisine),esc(m.vendor),m.vendor_bill_type==='cash'?'Cash':m.vendor_bill_type==='credit'?'Credit':'—',esc(m.reason),esc(m.actor_name),money(m.unit_cost_minor),money(m.total_cost_minor)]));
    }
    function openStockMovement(delivery){
        const dialog=document.createElement('dialog');
        dialog.className='operations-dialog stock-movement-dialog';
        dialog.setAttribute('aria-labelledby','stockMovementTitle');
        dialog.innerHTML=`<form method="dialog"><h2 id="stockMovementTitle">Stock movement</h2><button class="btn btn-outline" autofocus>Close</button></form><p>${esc(delivery.itemName)}</p><div data-movement-rows aria-live="polite"></div><div class="queue-pager"></div>`;
        const target=dialog.querySelector('[data-movement-rows]'),controls=dialog.querySelector('.queue-pager');
        const filters={delivery:delivery.id,allDates:'1'};
        const previous=[];
        let cursor=null;
        async function load(){
            target.textContent='Loading stock movements…';
            disablePager(controls);
            try{
                const result=await apiRequest('stock/history?'+query(filters,cursor));
                if(!dialog.open)return;
                target.innerHTML=result.rows.length?stockMovementTable(result.rows):'<p>No stock movements found for this item.</p>';
                pager(controls,previous.length,result.nextCursor,()=>{cursor=previous.pop();load();},()=>{previous.push(cursor);cursor=result.nextCursor;load();});
            }catch(error){
                if(dialog.open)target.textContent=error.message;
            }
        }
        dialog.addEventListener('close',()=>dialog.remove(),{once:true});
        document.body.append(dialog);
        dialog.showModal();
        load();
    }
    async function renderHistory(content){
        resetOwner();const filters=historyFilters,renderId=++historyRender;
        let generation=0, item=filters.item, shownPage=null, previous=[];
        content.innerHTML=`<details class="queue-filter-panel"><summary>Filters</summary><form class="queue-filters">${outletControl()}<label>Item<div data-history-item></div></label><label>Vendor<select name="vendor"><option value="">All vendors</option>${options(vendorsData,r=>r.name,r=>r.name)}</select></label><label>Movement<select name="type"><option value="">All movements</option>${options(['receipt','distribute','adjust','opening','assign','return','price'],r=>r,r=>r)}</select></label><label>Person<select name="person"><option value="">All people</option>${options(usersData)}</select></label><label>From (IST)<input type="date" name="from"></label><label>To (IST)<input type="date" name="to"></label><button type="submit" class="btn btn-outline">Apply filters</button><button type="button" class="btn btn-outline" data-history-today>Today</button></form></details>${reportRefreshControls}<div data-history-rows aria-live="polite"></div><div class="queue-pager"></div>`;
        const form=content.querySelector('form'),target=content.querySelector('[data-history-rows]');
        const controls=content.querySelector('.queue-pager');
        const refresh = bindReportRefresh(content, applyFilters);
        for(const [name,value] of Object.entries(filters))if(form.elements[name])form.elements[name].value=value;
        createItemPicker(form.querySelector('[data-history-item]'),masterItemsData,{optional:true,selected:item,onChange:value=>item=value});
        function applyFilters() {
            filterValues(form,filters);
            filters.item = item;
            filters.allDates = '1';
            content.querySelector('.queue-filter-panel').open = false;
            load({...filters});
        }
        function drawPager() {
            const page = shownPage;
            if (!page) return;
            pager(controls,previous.length,page.nextCursor,
                () => showPage(previous.at(-1),previous.slice(0,-1)),
                () => load(page.filters,page.nextCursor,[...previous,page]));
        }
        function showPage(page, earlier) {
            shownPage = page;
            previous = earlier;
            target.innerHTML = stockMovementTable(page.rows);
            const {from,to} = page.filters;
            content.querySelector('summary').textContent='Filters · '+(from===today() && to===today()?'Today (IST)':'Selected range');
            refresh.setLoadedAt(page.loadedAt);
            drawPager();
        }
        async function load(selected, cursor=null, earlier=[]) {
            const token = ++generation;
            const isCurrent = () => token===generation && renderId===historyRender &&
                target.isConnected && currentView==='inventory:history';
            if (!shownPage) target.textContent = 'Loading stock movements…';
            target.setAttribute('aria-busy','true');
            refresh.setBusy(true);
            disablePager(controls);
            try {
                const result = await apiRequest('stock/history?'+query(selected,cursor));
                if (isCurrent()) showPage({...result, filters:selected, loadedAt:new Date().toISOString()},earlier);
            } catch (error) {
                if (!isCurrent()) return;
                if (!shownPage) target.textContent = '';
                refresh.showError(error.message);
                drawPager();
            } finally {
                if (isCurrent()) {
                    target.setAttribute('aria-busy','false');
                    refresh.setBusy(false);
                }
            }
        }
        form.onsubmit=event=>{event.preventDefault();applyFilters();};
        form.querySelector('[data-history-today]').onclick=()=>{historyFilters={outlet:'',item:'',vendor:'',type:'',person:'',from:today(),to:today()};renderHistory(content);};
        await load({...filters});
    }
    function showReceived(){
        resetOwner();
        Object.assign(deliveryFilters,{view:'received',status:'',from:'',to:''});
    }
    function cuisineIssueReport(day, issues, outlet) {
        const groups = new Map();
        for (const issue of issues) {
            if (!groups.has(issue.cuisine)) groups.set(issue.cuisine, []);
            groups.get(issue.cuisine).push(issue);
        }
        const total = rows => money(rows.reduce((sum, row) => sum + (row.totalCostMinor ?? 0), 0));
        const unknown = issues.reduce((count, issue) => count + issue.unpricedIssues, 0);
        const quantity = new Intl.NumberFormat('en-IN', {maximumFractionDigits: 8});
        return `<article class="cuisine-issue-report">
            <h2>${esc(day)} (IST) · ${esc(outlet ? outletName(outlet) : 'All outlets')}</h2>
            <p><strong>Total recorded cost ${esc(total(issues))}</strong></p>
            ${unknown ? `<p>${unknown} ${unknown === 1 ? 'issue has' : 'issues have'} no recorded cost. Totals exclude these costs.</p>` : ''}
            ${Array.from(groups, ([cuisine, rows]) => `<section>
                <h3>${esc(cuisine)}</h3>
                <p>Recorded cost ${esc(total(rows))}</p>
                ${table(['Outlet', 'Item', 'Quantity issued', 'Unit cost', 'Recorded cost'], rows.map(row => [
                    esc(row.outlet), esc(row.itemName), esc(`${quantity.format(row.quantity)} ${row.unit || ''}`.trim()),
                    row.unitCostMinor == null ? 'Unavailable' : esc(money(row.unitCostMinor)),
                    row.totalCostMinor == null ? 'Unavailable' : esc(money(row.totalCostMinor)) + (row.unpricedIssues ? ' (partial)' : '')
                ]))}
            </section>`).join('')}
        </article>`;
    }
    function printCuisineIssues(day, report) {
        document.getElementById('cuisineIssuePrintFrame')?.remove();
        const frame = document.createElement('iframe');
        frame.id = 'cuisineIssuePrintFrame';
        frame.title = 'Daily Cuisine Issues print document';
        frame.tabIndex = -1;
        frame.setAttribute('aria-hidden', 'true');
        frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;';
        document.body.append(frame);
        const preview = frame.contentWindow;
        const printDocument = frame.contentDocument;
        printDocument.open();
        printDocument.write(`<!doctype html><html lang="en"><head><meta charset="utf-8">
            <title>Daily Cuisine Issues - ${esc(day)}</title>
            <style>
                @page { size: A4; margin: 15mm; }
                body { font: 11pt system-ui, sans-serif; color: #18242b; margin: 0; }
                h1 { font-size: 23pt; margin-bottom: 4pt; }
                h2 { color: #3b525b; font-size: 13pt; }
                h3 { margin-bottom: 3pt; }
                section { margin-top: 18pt; }
                h3, section p { break-after: avoid; }
                section p { margin-top: 0; }
                table { width: 100%; border-collapse: collapse; }
                thead { display: table-header-group; }
                tr { break-inside: avoid; }
                th, td { padding: 6pt; border-bottom: 1px solid #bcc9ce; text-align: left; overflow-wrap: anywhere; }
                th:nth-child(n+3), td:nth-child(n+3) { text-align: right; }
            </style></head><body>
            <h1>Daily Cuisine Issues</h1>${report}</body></html>`);
        printDocument.close();
        preview.addEventListener('afterprint', () => frame.remove(), {once:true});
        preview.focus();
        preview.print();
    }
    function renderCuisineIssues(content) {
        resetOwner();
        const filters = cuisineIssueFilters;
        content.innerHTML = `<form class="queue-filters"><label>Issue date (IST)<input type="date" name="day" required max="${today()}"></label>
            ${outletControl()}<label>Cuisine<select name="cuisine"><option value="">All cuisines</option>${options(cuisinesData, row => row.name, row => row.name)}</select></label>
            <button type="submit" class="btn btn-primary">View report</button>
            <button type="button" class="btn btn-outline" data-export-issues disabled>Export PDF</button></form>${reportRefreshControls}<div data-cuisine-issues aria-live="polite"></div>`;
        const form = content.querySelector('form');
        const target = content.querySelector('[data-cuisine-issues]');
        const exportButton = form.querySelector('[data-export-issues]');
        for (const [name, value] of Object.entries(filters)) if (form.elements[name]) form.elements[name].value = value;
        let generation = 0, hasResults = false;
        const refresh = bindReportRefresh(content, () => { if (form.reportValidity()) load(); });
        async function load() {
            const token = ++generation;
            const isCurrent = () => token===generation && target.isConnected && currentView==='operations:cuisine-issues';
            const selected = new URLSearchParams(new FormData(form));
            Object.assign(filters, Object.fromEntries(selected));
            refresh.setBusy(true);
            target.setAttribute('aria-busy','true');
            if (!hasResults) target.textContent = 'Loading issued items…';
            try {
                const { day, rows } = await apiRequest('stock/cuisine-issues?' + selected);
                if (!isCurrent()) return;
                const report = rows.length ? cuisineIssueReport(day, rows, selected.get('outlet')) : '';
                if (report) target.innerHTML = report;
                else target.textContent = `No items were issued for these filters on ${day} (IST).`;
                exportButton.disabled = !report;
                exportButton.onclick = report ? () => printCuisineIssues(day, report) : null;
                hasResults = true;
                refresh.setLoadedAt(new Date().toISOString());
            } catch (error) {
                if (!isCurrent()) return;
                if (!hasResults) target.textContent = '';
                refresh.showError(error.message);
            } finally {
                if (isCurrent()) {
                    target.setAttribute('aria-busy','false');
                    refresh.setBusy(false);
                }
            }
        }
        form.onsubmit = event => { event.preventDefault(); load(); };
        load();
    }
    window.DeliveryQueues={showReceived,render:renderDeliveries,refresh:()=>refreshDeliveries?.(),find:id=>rows.get(id),async accept(dispatchId,act){
        const deliveries=await allDispatchRows(dispatchId),remaining=deliveries.filter(d=>d.status==='Issued');
        if(!remaining.length){window.showToast('No items remain awaiting confirmation.','info');return;}
        if(!await window.showConfirmModal(`Accept the remaining ${remaining.length} item(s) in this delivery as received in full? Items already confirmed or reported with issues stay unchanged.`,'Accept remaining items'))return;
        return act('operations/deliveries/accept-all',{dispatchId,ids:remaining.map(d=>d.id)},showReceived);
    }};
    window.StockHistoryQueues={render:renderHistory};
    window.DailyCuisineIssues={render:renderCuisineIssues};
})();
