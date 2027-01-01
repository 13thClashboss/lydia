import { installPhoneResumeWatcher } from './resumeWatcher';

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
