import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { store } from './state/readerStore';
import './styles.css';

void store.init();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
