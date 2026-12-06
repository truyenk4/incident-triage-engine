import { useState } from 'react';
import { API_BASE_URL } from './api/client';
import { ChatWidgetPage } from './pages/ChatWidgetPage';
import { OpsDashboardPage } from './pages/OpsDashboardPage';

type Tab = 'chat' | 'ops';

function resolveInitialTab(): Tab {
  return window.location.pathname.startsWith('/ops') ? 'ops' : 'chat';
}

export function App() {
  const [tab, setTab] = useState<Tab>(resolveInitialTab);

  const switchTab = (next: Tab) => {
    setTab(next);
    const nextPath = next === 'ops' ? '/ops' : '/';
    if (window.location.pathname !== nextPath) {
      window.history.pushState({}, '', nextPath);
    }
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <h1>Multi-Tenant Incident Triage &amp; Action Engine</h1>
          <p>Gemini Tool Calling • Hardcoded Backend Policy Guardrails • Transactional Outbox</p>
        </div>
        <nav className="tabs">
          <button
            type="button"
            className={`tab-btn ${tab === 'chat' ? 'active' : ''}`}
            onClick={() => switchTab('chat')}
          >
            Customer Chat Simulator
          </button>
          <button
            type="button"
            className={`tab-btn ${tab === 'ops' ? 'active' : ''}`}
            onClick={() => switchTab('ops')}
          >
            Admin Ops Dashboard
          </button>
          <a
            className="tab-btn"
            href={`${API_BASE_URL}/docs`}
            target="_blank"
            rel="noreferrer"
            style={{ textDecoration: 'none' }}
          >
            Swagger API Docs
          </a>
        </nav>
      </header>

      {tab === 'chat' ? <ChatWidgetPage /> : <OpsDashboardPage />}
    </div>
  );
}

