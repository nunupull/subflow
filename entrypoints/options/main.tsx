import React from 'react';
import ReactDOM from 'react-dom/client';
import '@/styles/app.css';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { OptionsApp } from './App';

const rootEl = document.getElementById('root');
if (rootEl) {
  ReactDOM.createRoot(rootEl).render(
    <React.StrictMode>
      <ErrorBoundary scope="SubFlow Options">
        <OptionsApp />
      </ErrorBoundary>
    </React.StrictMode>,
  );
}
