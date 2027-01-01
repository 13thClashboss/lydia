import { useEffect, useRef, useState } from 'react';

type Source = 'camera' | 'screen';

// Use the browser media APIs so desktop runtimes with a system screen
// picker can share a window. Never request video when a call starts.
export function LiveVision({ socket, children }: { socket: WebSocket; children: React.ReactNode }) {
  const [source, setSource] = useState<Source>();
  const [error, setError] = useState('');
  const preview = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const generation = useRef(0);

  const stop = () => {
    generation.current++;
    stream.current?.getTracks().forEach(track => track.stop());
    stream.current = null;
    if (preview.current) preview.current.srcObject = null;
    setSource(undefined);
  };

  useEffect(() => {
    const hide = () => { if (document.hidden) stop(); };
    document.addEventListener('visibilitychange', hide);
    socket.addEventListener('close', stop);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      socket.removeEventListener('close', stop);
      stop();
    };
  }, [socket]);

  const start = async (kind: Source) => {
    const token = ++generation.current;
    setError('');
    setSource(kind);
    try {
      const media = kind === 'camera'
        ? await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false })
        : await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      if (generation.current !== token || !preview.current || document.hidden) {
        media.getTracks().forEach(track => track.stop());
        return;
      }
      stream.current = media;
      media.getVideoTracks()[0].onended = stop;
      preview.current.srcObject = media;
      await preview.current.play();
    } catch {
      if (token !== generation.current) return;
      stop();
      setError('Video unavailable. Allow access or continue with voice.');
    }
  };

  useEffect(() => {
    if (!source) return;
    const canvas = document.createElement('canvas');
    const timer = window.setInterval(() => {
      const video = preview.current;
      if (!video || !stream.current || video.readyState < 2 || document.hidden ||
          socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 256000) return;
      const scale = Math.min(1, 768 / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const data = canvas.toDataURL('image/jpeg', 0.72).split(',')[1];
      socket.send(JSON.stringify({ realtimeInput: { video: { mimeType: 'image/jpeg', data } } }));
    }, 1000);
    return () => clearInterval(timer);
  }, [source, socket]);

  return <div className="flex flex-col items-center gap-2 text-sm">
    {!source && children}
    <video className={source ? 'rounded-2xl h-36 max-w-full' : 'hidden'} ref={preview} playsInline muted />
    {source ? <button className="rounded-full bg-neutral-900 px-4 py-3" onClick={stop}>
      Stop sharing {source} with Gemini
    </button> : <div className="flex flex-wrap justify-center gap-2">
      <button className="rounded-full bg-night-700 px-3 py-3" onClick={() => start('camera')}>Share camera with Gemini</button>
      {typeof navigator.mediaDevices?.getDisplayMedia === 'function' &&
        <button className="rounded-full bg-night-700 px-3 py-3" onClick={() => start('screen')}>Share screen with Gemini</button>}
    </div>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
