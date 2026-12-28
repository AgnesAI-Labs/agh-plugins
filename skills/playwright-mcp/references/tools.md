# Tool reference (23 tools)
All return text; `filename` writes to disk instead of inline.

- **Nav:** `browser_navigate`(url*) · `browser_navigate_back`()
- **Observe (RO):** `browser_snapshot`(target?,depth?,boxes?,filename?) · `browser_take_screenshot`(type?"png"|"jpeg",target?,element?,fullPage?,filename?; omit `filename` for inline, no fullPage+target) · `browser_console_messages`(level?"info"|"warning"|"error"|"debug",all?,filename?) · `browser_network_requests`(static?false,filter?,filename?) · `browser_network_request`(index* 1-based,part?,filename?)
- **Interact (mutates):** `browser_click`(target*,element?,button?"left"|"right"|"middle",doubleClick?,modifiers?["Shift","Control","Alt","Meta"]) · `browser_type`(target*,text*,element?,submit?,slowly?) · `browser_fill_form`(fields*[{target,name,type:"textbox"|"checkbox"|"radio"|"combobox"|"slider",value}]) · `browser_hover`(target*,element?) · `browser_drag`(startTarget*,endTarget*,startElement?,endElement?) · `browser_drop`(target*,paths?,data?{mime:str},element?; needs paths|data) · `browser_select_option`(target*,values*[],element?) · `browser_press_key`(key*) · `browser_file_upload`(paths?; omit cancels) · `browser_handle_dialog`(accept*,promptText?)
- **JS:** `browser_evaluate`(function*"()=>…"/"(el)=>…",target?,element?,filename?) · `browser_run_code_unsafe`(code?"async (page)=>{…}",filename?) — **RCE-equivalent**
- **Tabs/Wait:** `browser_resize`(width*,height*) · `browser_tabs`(action*"list"|"new"|"select"|"close",index?,url?) · `browser_wait_for`(text?,textGone?,time? sec) · `browser_close`()
