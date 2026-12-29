import React from 'react';
import {createRoot} from 'react-dom/client';
import App from './App';
import {initializeAppearance} from '../appearance';
import '../appearance.css';
import './shell.css';
import './workspace-chrome.css';
import './branch-graph.css';
import './session-surface.css';
import './work-review.css';

initializeAppearance();
createRoot(document.getElementById('root')!).render(<React.StrictMode><App/></React.StrictMode>);
