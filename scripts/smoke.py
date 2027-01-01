"""Run with Python Playwright and Chromium against Vite on port 5180."""
from playwright.sync_api import sync_playwright, expect

with sync_playwright() as driver:
    browser = driver.chromium.launch(executable_path='/usr/bin/chromium')
    context = browser.new_context(viewport={'width': 360, 'height': 740}, service_workers='block')
    errors = []
    context.on('page', lambda page: page.on('pageerror', lambda exc: errors.append(str(exc))))
    context.add_init_script(r"""
        const originalFetch = window.fetch;
        window.fetch = (url, options) => {
            if (String(url).includes('/chat/completions')) {
                return Promise.resolve(new Response('data: {"choices":[{"delta":{"content":"Sample reply"}}]}\n\ndata: [DONE]\n\n',
                    {headers: {'Content-Type': 'text/event-stream'}}));
            }
            if (String(url).startsWith('https:')) throw Error('Unexpected external request');
            return originalFetch(url, options);
        };
        window.SpeechRecognition = class {
        start() { window.speech = this }
        stop() { this.onend() }
    }""")
    home = 'http://127.0.0.1:5180/'
    app = context.new_page()
    app.goto(home)
    expect(app.get_by_role('heading', name='Lydia', exact=True)).to_be_visible()
    assert app.evaluate('''async () => {
        const { classifyIntent } = await import('/src/router.ts');
        const { parseDeviceCommand } = await import('/src/deviceControl.ts');
        const { extractBrowseCalls } = await import('/src/browserAgent.ts');
        const intents = ['Hello', 'Write a Python function', 'Draw me a picture', 'Calculate 4+4'];
        const commands = ['open calculator', 'turn on the flashlight', 'search for pizza',
                          'set a timer for 5 minutes', 'set an alarm for 7 am'];
        return [intents.map(text => classifyIntent(text).intent),
                classifyIntent('Hello', true).intent,
                commands.map(text => parseDeviceCommand(text)?.command.kind),
                parseDeviceCommand('Should I open calculator?'),
                extractBrowseCalls('Checking [[TOOL:browse action=search query=coffee]]').calls.length];
    }''') == [['chat', 'coding', 'image', 'reasoning'], 'voice',
              ['openApp', 'flashlight', 'search', 'timer', 'alarm'], None, 1]
    app.get_by_label('Settings', exact=True).click()
    sections = app.get_by_label('Settings section')
    for section in ['local', 'roles', 'device', 'character', 'memory', 'data', 'providers']:
        sections.select_option(section)
        expect(app.get_by_text("This page failed to load", exact=False)).to_have_count(0)
        expect(sections).to_have_value(section)
        expect(app.get_by_label('Back to chat')).to_be_visible()
    app.get_by_label('Back to chat').click()
    app.screenshot(path='/tmp/lydia-home.png')
    app.get_by_label('Message', exact=True).fill('Hello there')
    app.get_by_label('Send message').click()
    expect(app.get_by_text('Sample reply', exact=True)).to_be_visible()
    app.get_by_label('New chat', exact=True).first.click()
    app.get_by_label('Your chats').click()
    expect(app.get_by_text('Hello there', exact=True)).to_be_visible()
    panel = context.new_page()
    panel.goto(home + '?panel=1')
    expect(panel.get_by_label('Close assistant')).to_be_visible()
    for w,h in [(320,568), (740,360), (390,844)]:
        panel.set_viewport_size({'width':w,'height':h})
        rect = panel.locator('.chat-shell').bounding_box()
        assert rect['y'] > 0 and rect['height'] < h * .75, rect
        assert panel.evaluate('document.body.scrollWidth <= innerWidth')
    panel.get_by_label('Talk to Lydia').click()
    panel.evaluate("speech.onresult({results:[[{transcript:'Hello from speech'}]]})")
    expect(panel.get_by_text('Sample reply', exact=True)).to_be_visible()
    expect(app.get_by_text('Hello from speech', exact=True)).to_be_visible()
    panel.screenshot(path='/tmp/lydia-panel.png')
    app.reload()
    app.evaluate('''() => {
        window.speech = null;
        window.SpeechSynthesisUtterance = class {constructor(text){ this.text=text }};
        window.speechSynthesis.getVoices = () => [{name:'Test',lang:'en-US'}];
        window.speechSynthesis.speak = utter => {window.playing=utter; utter.onstart?.()};
        window.speechSynthesis.cancel = () => {
            const utter=window.playing; window.playing=null; utter?.onend?.();
        };
    }''')
    app.get_by_label('Live voice call with Lydia').click()
    app.wait_for_function('!!window.speech')
    app.evaluate("window.initial=speech; speech.onresult({results:[[{transcript:'Hello Lydia'}]]})")
    app.wait_for_function("window.playing?.text==='Sample reply' && speech!==initial")
    app.evaluate("speech.onresult({results:[Object.assign([{transcript:'Sample reply'}],{isFinal:false})]})")
    assert app.evaluate('!!playing')
    app.evaluate("speech.onresult({results:[Object.assign([{transcript:'Please stop now'}],{isFinal:false})]})")
    app.wait_for_function('!playing')
    expect(app.get_by_text('Please stop now',exact=True)).to_be_visible()
    app.screenshot(path='/tmp/lydia-call.png')
    app.get_by_label('Mute microphone', exact=True).click()
    app.get_by_label('Unmute microphone', exact=True).click()
    app.get_by_label('End call', exact=True).click()
    expect(app.get_by_label('End call', exact=True)).to_have_count(0)
    assert not errors, errors
    browser.close()
    print('Smoke tests passed')
