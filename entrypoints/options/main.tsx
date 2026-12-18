import React from 'react';
import ReactDOM from 'react-dom/client';
import '@/styles/app.css';
import { OptionsApp } from './App';

const rootEl = document.getElementById('root');
if (rootEl) {
  ReactDOM.createRoot(rootEl).render(
    <React.StrictMode>
      <OptionsApp />
    </React.StrictMode>,
  );
}
