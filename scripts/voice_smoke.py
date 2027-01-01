"""Run against Vite on 5180. Exercise voice scheduling and both model lanes offline."""
from playwright.sync_api import sync_playwright

with sync_playwright() as driver:
    browser = driver.chromium.launch(executable_path='/usr/bin/chromium')
    page = browser.new_page()
    page.on("pageerror",lambda e:print(str(e),flush=True))
    page.route('**/probe', lambda route: route.fulfill(content_type='text/html', body='<main></main>'))
    page.goto('http://127.0.0.1:5180/probe')
    page.evaluate(r"""async () => {
      const assert = (ok, msg) => { if (!ok) throw Error(msg); };
      const {speechQueue,cleanDictation,isEcho} = await import('/src/voiceFlow.ts');
      assert(cleanDictation('um, where did I park') === 'where did I park?', 'dictation');
      assert(isEcho('the time','Here is the time.') && !isEcho('stop now','Here is the time.'), 'echo');
      let active = true, spoken = [], release;
      const queue = speechQueue(async text => {
        spoken.push(text); await new Promise(resolve=>release=resolve);
      }, () => active);
      queue.push('First. Sec');
      const pending = queue.finish('First. Second.');
      await Promise.resolve();
      assert(spoken.join() === 'First.', 'sentence ordering');
      active = false; release(); await pending;
      assert(spoken.length === 1, 'interruption');

      const actions = [], requests = [];
      let responses = [], offline = false, localFails = false;
      window.CapacitorCustomPlatform = {name:'android'};
      const plugin = (name, ...methods) => ({name, methods:methods.map(name=>({name,rtype:'promise'}))});
      window.Capacitor = {
        PluginHeaders:[plugin('DeviceControl','listApps','openApp','call'),
          plugin('LocalModel','listModels','loadModel','chat','addListener','removeListener')],
        addListener:()=>({remove:async()=>{}}),
        nativePromise:async (_,method,args)=>{
          if (method === 'addListener' || method === 'removeListener') return '1';
          if (method === 'listModels') return {models:[{tier:'mid',downloaded:true}],loadedTier:'mid'};
          if (method === 'loadModel') return {backend:'cpu'};
          if (method === 'chat') {
            if (localFails) throw Error('offline model failed');
            return {text:responses.shift()};
          }
          actions.push(method);
          if(method==='listApps') return {apps:[{label:'Maps',packageName:'maps'}]};
          if(method==='openApp') return {label:args.name};
          throw Error('unexpected action '+method);
        }
      };
      const {runAgent,visibleAnswer} = await import('/src/agent.ts');
      const {loadSettings} = await import('/src/storage.ts');
      assert(visibleAnswer('Hello [[TOOL:open')==='Hello','marker');
      window.fetch = async (url,opts) => {
        requests.push(opts.body);
        if (offline) throw Error('network failed');
        const chunk = JSON.stringify({choices:[{delta:{content:responses.shift()}}]});
        return new Response('data: '+chunk+'\n\ndata: [DONE]\n\n');
      };
      const settings = {...loadSettings(),localTier:'mid',smartRouting:true};
      settings.roles.chat=settings.roles.chat.slice(0,1);
      const run = (preferCloud=true) => runAgent({settings,system:'test',preferCloud,
        turns:[{role:'user',content:'find maps'}],signal:new AbortController().signal,show:()=>{}});
      responses=['[[TOOL:list_apps]]','[[TOOL:open_app name=Maps]]','Done.'];
      assert((await run()).text==='Done.' && actions.join()==='listApps,openApp' && requests[1].includes('Maps'),'tool feedback '+actions);
      responses=['Local answer.']; offline=true;
      assert((await run()).answeredBy==='local','cloud to local');
      responses=['Cloud answer.']; offline=false; localFails=true;
      assert((await run(false)).text==='Cloud answer.' && !responses.length,'local to cloud');
      localFails=false;
      responses=['[[TOOL:open_app name=Maps]]','Opened.'];
      assert((await run(false)).text==='Opened.' && actions.join()==='listApps,openApp,openApp','local tools');
      window.confirm=()=>false;
      responses=['[[TOOL:browse action=search query=coffee]]'];
      assert((await run()).text==='Cancelled.', 'browser consent');
    }""")
    browser.close()
    print('Voice queue, echo, cleanup, tool feedback, browser consent and model fallback passed')
