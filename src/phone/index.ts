import { installPhoneResumeWatcher } from './resumeWatcher';
import { Capacitor } from '@capacitor/core';
import { ensureWhisper, refreshWhisperReady } from '../whisper';

export * from './native';
export * from './safety';
export * from './messaging';
export * from './agentLoop';
export * from './loopHardening';
export * from './resume';
export { installPhoneResumeWatcher, resumeSavedPhoneTaskIfAny } from './resumeWatcher';
export { default as PhoneControlSettings } from './PhoneControlSettings';

// App.tsx imports this module on every launch, so installing the resume
// watcher here lets a saved phone task continue after an app kill with
// no extra wiring in the chat UI. Web builds get a no-op.
installPhoneResumeWatcher();

// Same launch hook for built-in Whisper voice-in (Android app only): check
// the on-device model and start its one-time download in the background
// when it is missing. Progress shows in the download notification; until
// it is ready, voice input keeps using the phone's own recognition.
if (Capacitor.isNativePlatform()) {
  void refreshWhisperReady()
    .then((ready) => (ready ? true : ensureWhisper()))
    .catch(() => {});
}
