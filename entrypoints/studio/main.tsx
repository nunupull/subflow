import React from 'react';
import ReactDOM from 'react-dom/client';
import '@/styles/app.css';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { StudioApp } from './App';

const rootEl = document.getElementById('root');
if (rootEl) {
  ReactDOM.createRoot(rootEl).render(
    <React.StrictMode>
      <ErrorBoundary scope="SubFlow Studio">
        <StudioApp />
      </ErrorBoundary>
    </React.StrictMode>,
  );
}
