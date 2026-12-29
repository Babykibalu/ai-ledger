import { useEffect, useRef, useState } from 'react';
import { Delete, LockKeyhole, ScanFace } from 'lucide-react';
import { ApiRequestError, isPasskeySupported, login, loginWithPasskey } from '../api/client';

export function AuthGate({ pinConfigured, passkeysConfigured = false, onSuccess }: {
  pinConfigured: boolean;
  passkeysConfigured?: boolean;
  onSuccess: () => void;
}) {
  const buffer = useRef('');
  const [length, setLength] = useState(0);
  const [busy, setBusy] = useState(false);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [error, setError] = useState('');
  const canUsePasskey = Boolean(pinConfigured && passkeysConfigured && isPasskeySupported());

  async function unlockWithPasskey() {
    if (!canUsePasskey || busy || passkeyBusy) return;
    setPasskeyBusy(true);
    setError('');
    try {
      const result = await loginWithPasskey();
      if (!result.ok) throw new Error(result.message || '生物识别解锁失败，请改用 PIN');
      onSuccess();
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      if (name === 'NotAllowedError' || name === 'AbortError') {
        setError('已取消生物识别，可继续输入 6 位 PIN');
      } else {
        setError(err instanceof Error ? err.message : '生物识别失败，请改用 6 位 PIN');
      }
    } finally {
      setPasskeyBusy(false);
    }
  }

  async function press(key: string) {
    if (!pinConfigured || busy || passkeyBusy || buffer.current.length === 6) return;
    setError('');
    if (key === 'Backspace') buffer.current = buffer.current.slice(0, -1);
    else if (key === 'Escape') buffer.current = '';
    else if (/^[0-9]$/.test(key)) buffer.current += key;
    setLength(buffer.current.length);
    if (buffer.current.length !== 6) return;
    setBusy(true);
    try {
      const result = await login(buffer.current);
      if (!result.ok || !result.token) throw new Error(result.message || '解锁失败，请重试');
    } catch (err) {
      const code = err instanceof ApiRequestError ? err.code : undefined;
      setError(code === 'INVALID_PIN' ? 'PIN 不正确，请重新输入'
        : code === 'PIN_NOT_CONFIGURED' ? '请先在服务端配置 APP_ACCESS_PIN 后刷新'
        : err instanceof Error ? err.message : '解锁失败，请检查网络后重试');
      navigator.vibrate?.([45, 45, 45]);
      return;
    } finally {
      buffer.current = '';
      setLength(0);
      setBusy(false);
    }
    onSuccess();
  }

  useEffect(() => {
    function handleKey(event: KeyboardEvent) {
      if (event.ctrlKey || event.altKey || event.metaKey || event.repeat) return;
      if (/^(?:[0-9]|Backspace|Escape)$/.test(event.key)) {
        event.preventDefault();
        void press(event.key);
      }
    }
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  });

  return <main className="safe-top safe-bottom flex min-h-dvh items-center justify-center px-6 py-10">
    <section className="flex w-full max-w-xs flex-col items-center text-center" aria-busy={busy}>
      <div className="statement-card mb-5 grid size-14 place-items-center !p-0 text-accent">
        <LockKeyhole size={24} aria-hidden="true" />
      </div>
      <h1 className="text-2xl font-semibold tracking-tight">解锁 <span translate="no">AI</span> 账本</h1>
      {!pinConfigured ? <p className="card mt-6 text-sm leading-7 text-muted">
        首次使用请在服务端将 <code translate="no" className="rounded bg-[var(--card-soft)] px-1.5 py-0.5 text-ink">APP_ACCESS_PIN</code> 设为 6 位数字，生效后刷新页面。
      </p> : <>
        <p className="mt-1.5 text-sm text-muted" aria-live="polite">
          {passkeyBusy ? '正在验证面容 / 触控 ID…' : busy ? '正在验证 PIN…' : '输入 6 位数字 PIN（支持键盘数字键）'}
        </p>
        {canUsePasskey && <button type="button" disabled={busy || passkeyBusy}
          onClick={() => void unlockWithPasskey()}
          className="btn-primary mt-5 inline-flex w-full max-w-[276px] items-center justify-center gap-2 !rounded-2xl !py-3 text-sm shadow-card">
          <ScanFace size={18} aria-hidden="true" />
          <span>{passkeyBusy ? '正在唤起面容 / 触控 ID…' : '使用面容 ID / 触控 ID 解锁'}</span>
        </button>}
        <div className={(canUsePasskey ? 'mt-5' : 'mt-7') + ' flex gap-4 ' + (error ? 'pin-shake' : '')}
          role="img" aria-label={'已输入 ' + length + ' 位，共 6 位'}>
          {Array.from({ length: 6 }, (_, i) => <span key={i}
            className={'size-3 rounded-full border transition-[background-color,border-color,transform] duration-150 ' +
              (error ? 'border-[var(--danger)]' : i < length ? 'scale-110 border-accent bg-accent' : 'border-muted/50')} />)}
        </div>
        <p role="alert" aria-live="polite" className="my-4 min-h-5 text-xs font-medium text-[var(--danger)]">{error}</p>
        <div className="grid w-full max-w-[276px] grid-cols-3 justify-items-center gap-y-3.5">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', 'Backspace'].map(key =>
            key ? <button type="button" key={key} disabled={busy || passkeyBusy} onClick={() => void press(key)}
              aria-label={key === 'Backspace' ? '删除一位' : key}
              className={'grid size-[clamp(58px,8.8dvh,72px)] place-items-center rounded-full text-[26px] font-medium transition-[transform,background-color,border-color] duration-120 active:scale-92 ' +
                (key === 'Backspace'
                  ? 'text-muted hover:bg-[var(--card-soft)] hover:text-ink'
                  : 'border border-line bg-card shadow-card hover:border-[var(--border-strong)] hover:bg-[var(--card-soft)]')}>
              {key === 'Backspace' ? <Delete size={22} aria-hidden="true" /> : key}
            </button> : <span key="blank" aria-hidden="true" />)}
        </div>
      </>}
    </section>
  </main>;
}
