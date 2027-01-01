import { useEffect, useRef, useState } from 'react';
import { hasAssistant, routeSpeaker } from './assistant';
import { MicIcon, MicOffIcon, PhoneOffIcon, VolumeIcon, StopIcon } from './icons';

export function CallControls({ muted, toggle, finish, interrupt }: {
  muted: boolean; toggle: () => void; finish: () => void; interrupt?: () => void;
}) {
  const [speaker, setSpeaker] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [routeError, setRouteError] = useState(false);
  const hangup = useRef(finish);
  hangup.current = finish;
  useEffect(() => {
    const start = Date.now();
    const timer = setInterval(() => setElapsed(Math.floor((Date.now() - start) / 1000)), 1000);
    const end = () => hangup.current();
    window.addEventListener('lydia-hangup', end);
    return () => { clearInterval(timer); window.removeEventListener('lydia-hangup', end); };
  }, []);
  return <>
    <time className="tabular-nums text-neutral-400">{String(Math.floor(elapsed / 60)).padStart(2,'0')}:{String(elapsed % 60).padStart(2,'0')}</time>
    {routeError && <p role="alert">Android could not switch the audio output.</p>}
    <div className="glass call-controls">
      {hasAssistant() && <button aria-label="Speaker" aria-pressed={speaker} onClick={() =>
        routeSpeaker(!speaker).then(() => { setSpeaker(!speaker); setRouteError(false); }).catch(() => setRouteError(true))}>
        <VolumeIcon size={22}/>
      </button>}
      <button aria-label={muted ? 'Unmute microphone' : 'Mute microphone'} aria-pressed={muted} onClick={toggle}>
        {muted ? <MicOffIcon size={24}/> : <MicIcon size={24}/>}
      </button>
      {interrupt && <button aria-label="Stop speaking and listen" onClick={interrupt}><StopIcon size={21}/></button>}
      <button aria-label="End call" onClick={finish}><PhoneOffIcon size={24}/></button>
    </div>
  </>;
}
