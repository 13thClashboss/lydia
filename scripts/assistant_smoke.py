"""Vite on 127.0.0.1:5180. Mock network, Android bridge and camera."""
from playwright.sync_api import sync_playwright, expect

url = 'http://127.0.0.1:5180/'
with sync_playwright() as driver:
    browser = driver.chromium.launch(executable_path='/usr/bin/chromium')
    context = browser.new_context(viewport={'width': 360, 'height': 780}, service_workers='block')
    errors = []
    context.on('page', lambda page: page.on('pageerror', lambda e: errors.append(str(e))))
    context.add_init_script(r"""
      window.sent = [];
      window.framesSent = 0;
      window.fetch = async (url, opts) => {
        if (!String(url).includes('streamGenerateContent')) throw Error('Unexpected request');
        sent.push(JSON.parse(opts.body));
        return new Response('data: {"candidates":[{"content":{"parts":[{"text":"Reviewed document"}]}}]}');
      };
      const WS = window.WebSocket;
      window.WebSocket = class extends EventTarget {
        static OPEN = 1;
        readyState = 1;
        bufferedAmount = 0;
        constructor(url, protocol) {
          super();
          if (!String(url).includes('generativelanguage.googleapis.com')) return new WS(url, protocol);
          window.callSocket = this;
          setTimeout(() => this.onopen(), 10);
        }
        send(frame) {
          const data = JSON.parse(frame);
          if (data.setup) this.onmessage({data:'{"setupComplete":{}}'});
          if (data.realtimeInput?.video?.data.startsWith('/9j')) window.framesSent++;
        }
        close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
      };
      if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = async ({video}) => {
        if (!video) return new AudioContext().createMediaStreamDestination().stream;
        const canvas = document.createElement('canvas');
        const stream = canvas.captureStream();
        canvas.getContext('2d').fillRect(0, 0, 160, 120);
        window.camera = stream.getVideoTracks()[0];
        return stream;
      };
    """)
    page = context.new_page()
    page.goto(url)
    expect(page.get_by_label('Add context', exact=True)).to_be_visible()
    assert page.evaluate("""async () => {
      const {parseDeviceCommand: parse} = await import('/src/deviceControl.ts');
      const commands = ['Battery level', "What's my battery level?", 'Go home', 'Show recent apps',
        'Open quick settings', 'Open camera', 'Directions to Central Park', 'Show notifications',
        'Create a calendar event called Team lunch', 'Draft an email to alex@example.com'];
      return [commands.map(c => parse(c)?.command.request.action),
        ['alarm at 23:15', 'alarm at 00:02','alarm at 24:00','alarm at 13:00 pm','alarm at 12 am',
        'alarm at 12 pm'].map(c=>parse(c)?.command.hour),
        parse('Call 555-1234').needsConfirm,parse('Text 555-1234 saying hello').needsConfirm];
    }""") == [['battery','battery','home','recents','quickSettings','camera','directions',
               'notifications','calendar','email'], [23,0,None,None,0,12], True, True]

    def attach(name, mime, content):
        page.get_by_label('Add context', exact=True).click()
        with page.expect_file_chooser() as chooser:
            page.get_by_text('Photo or document', exact=True).click()
        chooser.value.set_files({'name':name,'mimeType':mime,'buffer':content})

    attach('notes.txt', 'text/plain', b'private note')
    page.get_by_label('Message', exact=True).fill('Open camera')
    page.get_by_label('Send message').click()
    expect(page.get_by_text('Nothing was uploaded', exact=False)).to_be_visible()
    assert page.evaluate('sent.length') == 0
    page.evaluate("""() => {
        const key='lydia.settings.v1', s=JSON.parse(localStorage[key]);
        s.providers.push({id:'mock',name:'Mock',type:'gemini',apiKey:'mock',baseUrl:''});
        s.callMode='gemini';
        localStorage[key]=JSON.stringify(s);
    }""")
    page.reload()
    for index,(name,mime,data) in enumerate([('report.pdf','application/pdf',b'%PDF-1.5'),
                                           ('photo.png','image/png',b'photo bytes'),
                                           ('notes.txt','text/plain',b'private note')],1):
        attach(name,mime,data)
        expect(page.get_by_text(name, exact=True)).to_be_visible()
        page.get_by_label('Message', exact=True).fill('Open camera')
        page.get_by_label('Send message').click()
        expect(page.get_by_text('Reviewed document', exact=True)).to_have_count(index)
    parts = page.evaluate('sent.map(item=>item.contents[0].parts[0])')
    assert parts[0]['inlineData']['mimeType'] == 'application/pdf'
    assert parts[1]['inlineData']['mimeType'] == 'image/png'
    assert 'private note' in parts[2]['text']
    assert 'private note' not in page.evaluate("localStorage['lydia.chats.v1']")
    attach('file.bin','application/octet-stream',b'bad format')
    expect(page.get_by_text('Choose a photo', exact=False)).to_be_visible()
    page.get_by_label('Live voice call with Lydia').click()
    page.get_by_text('Share camera with Gemini', exact=True).click()
    page.wait_for_function('framesSent > 0', timeout=8000)
    page.get_by_text('Stop sharing camera with Gemini').click()
    page.wait_for_function('camera.readyState === "ended"')
    page.evaluate('callSocket.onclose({code:1000})')
    expect(page.get_by_label('End call')).to_have_count(0)
    page.close()

    panel = context.new_page()
    panel.add_init_script("""window.actions=[];
      window.CapacitorCustomPlatform={name:'android'};
      window.Capacitor={PluginHeaders:[{name:'Automation',methods:[
        {name:'snapshot',rtype:'promise'}, {name:'act',rtype:'promise'}]}],
        nativePromise:async (_,method,args)=>{
          if (method === 'snapshot' && args.behindPanel) return {snapshotId:42, packageName:'sample.app',
            nodes:[{index:0,enabled:true,text:'Demo',clickable:true,scrollable:true},
                   {index:1,enabled:true,text:'Secret',password:true}]};
          actions.push(args); return {ok:true};
        }};
    """)
    panel.goto(url+'?panel=1')
    panel.get_by_label('Add context',exact=True).click()
    panel.get_by_text('View screen text and controls').click()
    expect(panel.get_by_label('Review screen text')).to_have_value('Demo')
    panel.get_by_text('Tap Demo').click()
    assert panel.evaluate('actions.length') == 0
    panel.get_by_text('Confirm tap').click()
    panel.wait_for_function('actions.length === 1')
    assert panel.evaluate('actions[0]') == {'index':0,'snapshotId':42,'action':'click','text':'Demo','confirmed':True}
    panel.get_by_label('Add context',exact=True).click()
    panel.get_by_text('View screen text and controls').click()
    panel.get_by_text('Scroll down').click()
    panel.wait_for_function('actions.length === 2')
    assert panel.evaluate('actions[1].direction') == 'down'
    assert not errors, errors
    browser.close()
    print('Assistant tests passed')
