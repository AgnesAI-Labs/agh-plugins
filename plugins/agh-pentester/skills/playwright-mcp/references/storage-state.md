# Cookies & storage (`browser_run_code_unsafe`)
```js
async page => page.context().cookies() // includes httpOnly
async page => page.evaluate(() => ({ ...localStorage })) // or sessionStorage
async page => { await page.evaluate(([k,v]) => localStorage.setItem(k,v), ['theme','dark']) }
async page => { await page.context().addCookies([{ name:'sid', value:'abc', domain:'example.com', path:'/', httpOnly:true, secure:true, sameSite:'Lax' }]) }
async page => { await page.context().clearCookies(); await page.evaluate(() => { localStorage.clear(); sessionStorage.clear() }) }
async page => JSON.stringify(await page.context().storageState()) // restore: addCookies(s.cookies) + setItem per s.origins
```
`browser_close` discards cookies; navigate to target origin before `localStorage`.
