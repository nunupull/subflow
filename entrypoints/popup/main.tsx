import React from 'react';
import ReactDOM from 'react-dom/client';
import '@/styles/app.css';
import { PopupApp } from './App';

const rootEl = document.getElementById('root');
if (rootEl) {
  ReactDOM.createRoot(rootEl).render(
    <React.StrictMode>
      <PopupApp />
    </React.StrictMode>,
  );
}
