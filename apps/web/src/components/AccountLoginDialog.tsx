// Account login dialog for the Huanxing-style account service.
//
// Two-step flow:
//   1. credentials — base URL (prefilled from the active brand) + username +
//      password → POST /api/account/login
//   2. selectModels — GET /api/account/models, pick which to register, then
//      POST /api/account/save-models. The returned provider config is applied
//      to the web BYOK config via onApplyProvider so in-app chat uses the
//      account relay immediately.
//
// All daemon calls go through the same /api/account/* endpoints the `od
// account` CLI uses. The full sk- key only ever arrives in the save-models
// response and is handed straight to onApplyProvider; it is never rendered.

import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Button } from '@open-design/components';
import type {
  AccountModel,
  AccountModelsResponse,
  AccountSaveModelsResponse,
  AccountStatus,
  BrandConfig,
} from '@open-design/contracts';
import { useT } from '../i18n';
import { modalOverlay, modalContent } from '../motion';
import { Icon } from './Icon';

export interface AccountProviderApplied {
  apiProtocol: 'openai' | 'anthropic';
  baseUrl: string;
  apiKey: string;
  activeModel: string;
  models: string[];
}

interface Props {
  open: boolean;
  brand: BrandConfig | null;
  status: AccountStatus | null;
  onClose: () => void;
  onStatusChange: (status: AccountStatus) => void;
  onApplyProvider: (provider: AccountProviderApplied) => void;
}

type Step = 'credentials' | 'selectModels';

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const resp = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    let message = `HTTP ${resp.status}`;
    try {
      const data = await resp.json();
      message = data?.error?.message ?? data?.error ?? message;
    } catch {
      /* keep status-line fallback */
    }
    throw new Error(message);
  }
  return resp.json() as Promise<T>;
}

export function AccountLoginDialog({ open, ...rest }: Props) {
  return (
    <AnimatePresence>
      {open ? <AccountLoginDialogBody {...rest} /> : null}
    </AnimatePresence>
  );
}

function AccountLoginDialogBody({
  brand,
  status,
  onClose,
  onStatusChange,
  onApplyProvider,
}: Omit<Props, 'open'>) {
  const t = useT();
  const closeRef = useRef<HTMLButtonElement | null>(null);

  const [step, setStep] = useState<Step>('credentials');
  const [url, setUrl] = useState(status?.baseUrl || brand?.serviceUrl || '');
  const [username, setUsername] = useState(status?.username || '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [models, setModels] = useState<AccountModel[]>([]);
  const [usableGroup, setUsableGroup] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  async function loadModels() {
    const data = await postJson<AccountModelsResponse>('/api/account/models', {})
      .catch(async () => {
        // models is a GET endpoint — fall back to fetch when POST 404s.
        const resp = await fetch('/api/account/models');
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return resp.json() as Promise<AccountModelsResponse>;
      });
    setModels(data.models);
    setUsableGroup(data.usableGroup);
    setSelected(new Set(data.selected.length > 0 ? data.selected : data.models.map((m) => m.modelName)));
  }

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = await postJson<AccountStatus>('/api/account/login', {
        baseUrl: url.trim(),
        username: username.trim(),
        password,
      });
      onStatusChange(next);
      await loadModels();
      setStep('selectModels');
    } catch (err) {
      setError(err instanceof Error ? err.message : t('account.loginFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function handleSave() {
    if (busy) return;
    const chosen = [...selected];
    if (chosen.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const result = await postJson<AccountSaveModelsResponse>('/api/account/save-models', {
        models: chosen,
        apiProtocol: 'openai',
      });
      if (result.apiKey) {
        onApplyProvider({
          apiProtocol: result.provider.apiProtocol,
          baseUrl: result.provider.baseUrl,
          apiKey: result.apiKey,
          activeModel: result.provider.activeModel,
          models: result.provider.models,
        });
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('account.loginFailed'));
    } finally {
      setBusy(false);
    }
  }

  function toggleModel(name: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  return (
    <motion.div
      className="new-project-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('account.title')}
      data-testid="account-login-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
      variants={modalOverlay}
      initial="hidden"
      animate="visible"
      exit="exit"
    >
      <motion.div
        className="new-project-modal account-login-modal"
        variants={modalContent}
        initial="hidden"
        animate="visible"
        exit="exit"
      >
        <header className="new-project-modal__head">
          <h2 className="new-project-modal__title">{t('account.title')}</h2>
          <button
            ref={closeRef}
            type="button"
            className="new-project-modal__close"
            onClick={onClose}
            disabled={busy}
            aria-label={t('account.close')}
            title={t('account.close')}
          >
            <Icon name="close" size={14} />
          </button>
        </header>
        <div className="new-project-modal__body account-login-modal__body">
          {step === 'credentials' ? (
            <form className="account-login-form" onSubmit={handleLogin}>
              <label className="account-login-field">
                <span>{t('account.baseUrl')}</span>
                <input
                  type="url"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://api.example.com"
                  autoComplete="url"
                  required
                />
              </label>
              <label className="account-login-field">
                <span>{t('account.username')}</span>
                <input
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  autoComplete="username"
                  required
                />
              </label>
              <label className="account-login-field">
                <span>{t('account.password')}</span>
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="current-password"
                  required
                />
              </label>
              {error ? (
                <div className="account-login-error" role="alert">
                  {error}
                </div>
              ) : null}
              <div className="account-login-actions">
                {brand?.rechargeUrl ? (
                  <a
                    className="account-login-link"
                    href={brand.rechargeUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t('account.recharge')}
                  </a>
                ) : null}
                {brand?.serviceUrl || brand?.officialUrl ? (
                  <a
                    className="account-login-link"
                    href={brand.officialUrl || brand.serviceUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t('account.official')}
                  </a>
                ) : null}
                <Button type="submit" disabled={busy}>
                  {busy ? t('account.signingIn') : t('account.loginCta')}
                </Button>
              </div>
            </form>
          ) : (
            <div className="account-login-models">
              <p className="account-login-models__hint">
                {t('account.selectModels')} ({usableGroup || 'default'})
              </p>
              {models.length === 0 ? (
                <p className="account-login-models__empty">{t('account.noModels')}</p>
              ) : (
                <ul className="account-login-models__list">
                  {models.map((m) => (
                    <li key={m.modelName}>
                      <label>
                        <input
                          type="checkbox"
                          checked={selected.has(m.modelName)}
                          onChange={() => toggleModel(m.modelName)}
                        />
                        <span>{m.modelName}</span>
                      </label>
                    </li>
                  ))}
                </ul>
              )}
              {error ? (
                <div className="account-login-error" role="alert">
                  {error}
                </div>
              ) : null}
              <div className="account-login-actions">
                <Button
                  variant="ghost"
                  type="button"
                  disabled={busy}
                  onClick={() => setStep('credentials')}
                >
                  {t('account.back')}
                </Button>
                <Button type="button" disabled={busy || selected.size === 0} onClick={handleSave}>
                  {busy ? t('account.saving') : t('account.save')}
                </Button>
              </div>
            </div>
          )}
        </div>
      </motion.div>
    </motion.div>
  );
}
