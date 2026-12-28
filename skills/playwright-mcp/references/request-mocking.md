# Request mocking (`browser_run_code_unsafe` + `page.route`)
```js
async page => { await page.route('**/*.{png,jpg,jpeg,webp,gif,svg,woff,woff2}', r => r.abort()); await page.reload() }
async page => { await page.route('**/api/user', r => r.fulfill({ status:200, contentType:'application/json', body:JSON.stringify({id:1,role:'admin'}) })) }
async page => { await page.route('**/api/config', async r => { const res = await r.fetch(); const j = await res.json(); j.featureFlag = true; await r.fulfill({ response:res, json:j }) }) }
async page => page.unroute('**/api/user') // or page.unrouteAll({ behavior:'ignoreErrors' })
```
Register before nav/reload; persists until unrouted/`browser_close`; `fulfill.body` is string/Buffer. For RO capture use `browser_network_requests`+`browser_network_request`.
