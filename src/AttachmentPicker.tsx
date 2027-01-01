import { useRef, useState } from 'react';
import { actOnScreen, snapshotUnderPanel, type ScreenSnapshot } from './automation';
import { readAttachment, type Attachment } from './attachments';
import { PlusIcon, XIcon } from './icons';

export function AttachmentPicker({ screen, disabled, attach, notice }: {
  screen: boolean; disabled: boolean; attach: (file: Attachment) => void; notice: (message: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [snapshot, setSnapshot] = useState<ScreenSnapshot>();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState('');
  const [selected, setSelected] = useState<number>();
  const nodes = snapshot?.nodes.filter(n => !n.password && !n.editable && n.enabled) ?? [];
  const buttons = nodes.filter(n => n.clickable && (n.text.trim() || n.contentDescription.trim()));
  const scrolling = nodes.find(n => n.scrollable);
  const target = buttons.find(n => n.index === selected);

  const readScreen = async () => {
    setWorking(true);
    setError('');
    try {
      const result = await snapshotUnderPanel();
      const lines = result.nodes.filter(n => !n.password && !n.editable)
        .map(n => (n.text || n.contentDescription).trim()).filter(Boolean);
      setPreview([...new Set(lines)].join('\n').slice(0, 24000));
      setSnapshot(result);
    } catch (e: any) {
      setError(e.message ?? 'Unable to read this screen.');
    } finally { setWorking(false); }
  };

  const act = async (direction?: 'up' | 'down') => {
    if (!snapshot || working || disabled) return;
    const node = direction ? scrolling : target;
    if (!node) return;
    setWorking(true);
    try {
      await actOnScreen({
        snapshotId: snapshot.snapshotId, index: node.index,
        ...(direction ? { action: 'scroll', direction } as const :
          { action: 'click', text: node.text.trim() ? node.text : node.contentDescription, confirmed: true } as const),
      });
      dialog.current?.close();
      notice(direction ? 'Scrolled.' : 'Tapped the selected control.');
    } catch (e: any) {
      setError(e.message ?? 'Action unavailable.');
      setSelected(undefined);
      setSnapshot(undefined);
    } finally { setWorking(false); }
  };

  return <>
    <button aria-label="Add context" disabled={disabled || working}
      className="grid place-items-center w-10 h-11 shrink-0 rounded-full text-neutral-200 disabled:opacity-40"
      onClick={() => dialog.current?.showModal()}><PlusIcon size={21} /></button>
    <input hidden ref={input} type="file" accept="image/jpeg,image/png,image/webp,application/pdf,.md,.csv,.txt"
      onChange={async e => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file) return;
        setWorking(true);
        try { attach(await readAttachment(file)); }
        catch (err: any) { notice(err.message); }
        finally { setWorking(false); }
      }} />
    <dialog ref={dialog} className="context-picker" aria-label="Add context or control your phone"
      onCancel={e => { if (working) e.preventDefault(); }}
      onClose={() => { setSnapshot(undefined); setSelected(undefined); setPreview(''); setError(''); }}>
      <header className="flex items-center justify-between">
        <h2 className="font-semibold text-lg">{snapshot ? 'Current screen' : 'Add context'}</h2>
        <button disabled={working} aria-label="Close options" onClick={() => dialog.current?.close()}><XIcon size={18}/></button>
      </header>
      {error && <p role="alert" className="text-neutral-200">{error}</p>}
      {!snapshot ? <>
        <button disabled={working} onClick={() => { dialog.current?.close(); input.current?.click(); }}>Photo or document</button>
        <p>JPG, PNG, WebP or PDF up to 8 MB. Text, Markdown or CSV up to 128 KB.</p>
        {screen && <>
          <button disabled={working} onClick={readScreen}>View screen text and controls</button>
          <p>Requires Lydia Accessibility. Review visible text or tap a control in the app underneath.</p>
        </>}
        <p>Send shares the attachment and your question with Gemini. Requires a Gemini API key. Only the question and answer are saved.</p>
      </> : <>
        <p className="break-all">{snapshot.packageName} · {snapshot.truncated ? 'Partial screen' : 'Visible labels'}</p>
        {target ? <>
          <p>Tap “{target.text || target.contentDescription}” in this app? This may change data immediately.</p>
          <button disabled={working} onClick={() => act()}>Confirm tap</button>
          <button disabled={working} onClick={() => setSelected(undefined)}>Cancel</button>
        </> : <>
          <textarea aria-label="Review screen text" rows={5} value={preview} onChange={e => setPreview(e.target.value)} />
          <button disabled={working || !preview.trim()} onClick={() => {
            attach({ name: 'Screen text', text: preview });
            dialog.current?.close();
          }}>Attach edited text for Gemini</button>
          <p>Remove private details before sending. The answer may include details from this screen.</p>
          {scrolling && <div className="flex gap-2">
            <button disabled={working} onClick={() => act('up')}>Scroll up</button>
            <button disabled={working} onClick={() => act('down')}>Scroll down</button>
          </div>}
          {buttons.length > 0 && <h3>Phone controls</h3>}
          {buttons.map(n => <button key={n.index} disabled={working} onClick={() => setSelected(n.index)}>
            Tap {n.text || n.contentDescription}
          </button>)}
        </>}
      </>}
    </dialog>
  </>;
}
