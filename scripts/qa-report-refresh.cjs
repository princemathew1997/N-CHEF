// Run against a disposable local qa-server.
const assert = require('node:assert/strict');
const {createRequire} = require('node:module');
const {resolve} = require('node:path');
const openNavigation = require('./qa-nav.cjs');
const requirePlaywright = createRequire(resolve(process.env.NCHEF_PLAYWRIGHT_ROOT,'package.json'));
const {chromium} = requirePlaywright('playwright');
const base = process.env.NCHEF_QA_URL || 'http://127.0.0.1:8891';
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base)) throw new Error('Disposable local QA server required.');

const reports = [
    {nav:'[data-inventory=prices]', path:'/api/prices', results:'[data-price-results]'},
    {nav:'[data-inventory=history]', path:'/api/stock/history', results:'[data-history-rows]'},
    {nav:'[data-operations=cuisine-issues]', path:'/api/stock/cuisine-issues', results:'[data-cuisine-issues]'}
];

async function signIn(page) {
    await page.goto(base);
    await page.locator('#username').fill('qa_admin');
    await page.locator('#password').fill('qa-only-password-2026');
    await page.locator('#loginBtn').click();
    await page.waitForFunction(() => currentUser?.role === 'admin');
    await page.locator('#page-loader').waitFor({state:'hidden'});
}

(async () => {
    const browser = await chromium.launch({headless:true,channel:'msedge'});
    try {
        const page = await browser.newPage({viewport:{width:1440,height:1000}});
        const requests = [], errors = [];
        let failPath = null;
        page.on('pageerror', error => errors.push(error.message));
        page.on('request', request => requests.push(new URL(request.url()).pathname));
        await page.route('**/api/**', route => {
            if (new URL(route.request().url()).pathname !== failPath) return route.continue();
            failPath = null;
            return route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'Report QA failure'})});
        });
        await signIn(page);
        await page.clock.install();

        for (const report of reports) {
            await openNavigation(page,report.nav);
            const loaded = page.locator('[data-report-loaded]:visible');
            await loaded.waitFor();
            const loadTime = await loaded.textContent();
            assert.match(loadTime,/^Loaded at .+ IST$/);
            const results = page.locator(report.results);
            const before = await results.innerHTML();
            const refresh = page.getByRole('button',{name:'Refresh report'});
            requests.length = 0;

            let newReceiptItem;
            if (report.path === '/api/prices') {
                const otherTab = await browser.newPage();
                try {
                    await signIn(otherTab);
                    newReceiptItem = await otherTab.evaluate(async () => {
                        const template = masterItemsData.find(item => item.active !== false);
                        const vendor = vendorsData[0].name;
                        const item = {id:crypto.randomUUID(),name:'QA Manual Refresh '+Date.now(),category:template.category,unit:template.unit,vendor};
                        await runDatabaseAction('changes',{changes:[{entity:'items',key:item.id,value:item}]});
                        await runDatabaseAction('stock/receipt',{
                            outletId:'brigade',itemId:item.id,quantity:1,vendor,vendorBillType:'cash',unitPrice:987.65
                        });
                        return item.id;
                    });
                } finally {
                    await otherTab.close();
                }
            }
            await page.clock.runFor(31000);
            assert.equal(requests.filter(path => ['/api/revision','/api/state',report.path].includes(path)).length,0);
            assert.equal(await loaded.textContent(),loadTime);
            assert.equal(await results.innerHTML(),before);

            failPath = report.path;
            await refresh.click();
            await page.locator('[data-report-error]:visible').filter({hasText:'Report QA failure'}).waitFor();
            assert.equal(await loaded.textContent(),loadTime);
            assert.equal(await results.innerHTML(),before);

            await refresh.click();
            await page.locator('[data-report-loaded]:visible').filter({hasNotText:loadTime}).waitFor();
            if (newReceiptItem) {
                const itemRow = results.locator('tr').filter({has:page.locator(`[data-price-item="${newReceiptItem}"]`)});
                assert.match(await itemRow.textContent(),/₹987\.65/);
            }
            assert.ok((await page.locator('[data-report-error]').allTextContents()).every(text => text === ''));
            assert.equal(requests.filter(path => path===report.path).length,2);
            assert.equal(requests.filter(path => ['/api/revision','/api/state'].includes(path)).length,0);
        }

        const catchUp = page.waitForResponse(response => new URL(response.url()).pathname === '/api/revision');
        await openNavigation(page,'[data-inventory=overview]');
        assert.ok((await catchUp).ok());
        assert.deepEqual(errors,[]);
        console.log('All three reports skip background reads, preserve results on errors, and refresh their timestamps. Work screens resume sync.');
    } finally {
        await browser.close();
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
