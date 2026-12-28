# Arbitrary Playwright code (`browser_run_code_unsafe`)
Runs `async (page)=>{…}` in server process (**RCE-equivalent**). Prefer `browser_*`/`browser_evaluate`. Return JSON-serializable values; never interpolate untrusted input.
```js
async page => { await page.reload({ waitUntil: 'domcontentloaded' }) } // or page.goForward()
async page => { await page.waitForLoadState('networkidle'); return page.title() }
async page => { await page.keyboard.down('Shift'); await page.mouse.click(100,120); await page.keyboard.up('Shift') }
async page => { await page.mouse.move(200,300); await page.mouse.down(); await page.mouse.move(600,700,{steps:20}); await page.mouse.up() } // wheel: page.mouse.wheel(0,800)
async page => { await page.pdf({ path:'/abs/page.pdf', format:'A4', printBackground:true }) }
async page => page.locator('body').ariaSnapshot()
async page => page.$$eval('table tr', trs => trs.slice(1).map(tr => [...tr.cells].map(td => td.textContent.trim())))
async page => { const cdp = await page.context().newCDPSession(page); const r = await cdp.send('Runtime.evaluate', { expression: 'document.cookie', returnByValue: true }); return r.result.value } // CDP JS / WAF 412 challenge
```
