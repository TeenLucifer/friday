import React from 'react'
import ReactDOM from 'react-dom/client'

import App from '@/App'
import '@fontsource/source-code-pro/latin-400.css'
import '@fontsource/source-code-pro/latin-500.css'
import '@fontsource/source-code-pro/latin-600.css'
import '@fontsource/source-code-pro/latin-700.css'
import '@/index.css'

// Initialize i18n
import '@/modules/i18n'

// Register service worker for PWA offline caching
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(err => {
    console.warn('Service worker registration failed:', err);
  });
}

const rootElement = document.getElementById('root')
if (!rootElement) {
  throw new Error('Unable to mount the app: #root is missing from the document')
}

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
