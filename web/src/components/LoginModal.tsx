import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { login, notifyLoginCancelled, notifyLoginSuccess, type LoginResult } from '../api';
import Modal from './Modal';

interface Props {
  open: boolean;
  onSuccess?: () => void;
  onCancel?: () => void;
}

export default function LoginModal({ open, onSuccess, onCancel }: Props) {
  const { t } = useTranslation();
  const [password, setPassword] = useState('');
  const [err, setErr] = useState<Exclude<LoginResult, 'ok'> | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setErr(null);
    try {
      const result = await login(password);
      if (result === 'ok') {
        setPassword('');
        notifyLoginSuccess();
        onSuccess?.();
      } else {
        setErr(result);
      }
    } finally {
      setBusy(false);
    }
  };

  const cancel = () => {
    setPassword('');
    setErr(null);
    notifyLoginCancelled();
    onCancel?.();
  };

  return (
    <Modal open={open} label={t('login.title')} onClose={busy ? undefined : cancel}>
      <h3>{t('login.title')}</h3>
      <p>{t('login.hint')}</p>
      <input
        type="password"
        value={password}
        placeholder={t('login.placeholder')}
        autoComplete="current-password"
        onChange={(e) => setPassword(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') void submit();
        }}
      />
      {err && (
        <div className="form-error">
          {err === 'wrong'
            ? t('login.wrong')
            : err === 'rate_limited'
              ? t('login.rateLimited')
              : t('login.network')}
        </div>
      )}
      <div className="modal-actions">
        <button type="button" disabled={busy} onClick={cancel}>
          {t('common.cancel')}
        </button>
        <button type="button" className="primary" disabled={busy} onClick={() => void submit()}>
          {t('login.submit')}
        </button>
      </div>
    </Modal>
  );
}
