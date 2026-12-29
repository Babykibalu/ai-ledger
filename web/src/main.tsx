import { Component, type ErrorInfo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App';

class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null; info: string }> {
  state = { error: null as Error | null, info: '' };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('AI Ledger render error:', error, info);
    this.setState({ info: info.componentStack ?? '' });
  }

  render() {
    if (this.state.error) {
      return <main className="app-shell">
        <section className="card space-y-3">
          <h1 className="text-lg font-semibold text-[var(--danger)]">页面渲染出错</h1>
          <pre className="inset-surface overflow-x-auto p-3 text-xs whitespace-pre-wrap break-all">
            {this.state.error.name}: {this.state.error.message}
            {'\n'}
            {this.state.error.stack}
            {this.state.info}
          </pre>
          <button type="button" className="btn-primary" onClick={() => window.location.reload()}>
            刷新页面
          </button>
        </section>
      </main>;
    }
    return this.props.children;
  }
}

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>,
);

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    reloading = true;
    window.location.reload();
  });

  navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).then(reg => {
    let lastCheckedAt = Date.now();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastCheckedAt < 60_000) return;
      lastCheckedAt = now;
      reg.update().catch(() => {});
    });
  }).catch(error => {
    console.warn('Service Worker 注册失败', error);
  });
}
