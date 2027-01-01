import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { DebugLauncher } from './DebugPanel';
import { registerServiceWorker } from './pwa';
import { installDebugLogger } from './debugLog';
import './index.css';

installDebugLogger();
registerServiceWorker();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    <DebugLauncher />
  </StrictMode>,
);
