import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type ApiError } from '../api';
import type { GistStatus } from '../types';
import Modal from './Modal';
import ConfirmDialog from './ConfirmDialog';

interface Props {
  open: boolean;
  onClose: () => void;
  onChanged: () => Promise<void>;
}

type Busy = 'load' | 'save' | 'push' | 'pull' | null;

export default function GistModal({ open, onClose, onChanged }: Props) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<GistStatus | null>(null);
  const [gistId, setGistId] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState<Busy>(null);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [pendingPull, setPendingPull] = useState(false);

  const dirty = token !== '' || (status !== null && gistId !== status.gistId);

  const load = useCallback(async () => {
    setBusy('load');
    try {
      const s = await api.getGist();
      setStatus(s);
      setGistId(s.gistId);
    } catch (e) {
      setMsg({ text: String((e as Error).message), ok: false });
    } finally {
      setBusy(null);
    }
  }, []);

  useEffect(() => {
    if (open) {
      setMsg(null);
      void load();
    } else {
      setToken('');
    }
  }, [open, load]);

  const close = () => {
    setToken('');
    setMsg(null);
    onClose();
  };

  const save = async (): Promise<boolean> => {
    setBusy('save');
    setMsg(null);
    try {
      await api.putGist({ token: token || undefined, gistId: gistId.trim() });
      setToken('');
      await load();
      setMsg({ text: t('gist.saved'), ok: true });
      return true;
    } catch (e) {
      setMsg({ text: String((e as ApiError).message ?? e), ok: false });
      return false;
    } finally {
      setBusy(null);
    }
  };

  const run = async (action: 'push' | 'pull'): Promise<void> => {
    // 输入已改但未保存时先保存，避免用服务端旧配置执行
    if (dirty && !(await save())) return;
    setBusy(action);
    setMsg(null);
    try {
      if (action === 'push') {
        const r = await api.gistPush();
        setMsg({ text: `${t('gist.okPush')} ${r.gistId ?? ''}`, ok: true });
      } else {
        await api.gistPull();
        setMsg({ text: t('gist.okPull'), ok: true });
        await onChanged();
      }
      await load();
    } catch (e) {
      setMsg({ text: String((e as ApiError).message ?? e), ok: false });
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <Modal open={open} label={t('gist.title')} onClose={busy ? undefined : close} className="gist-modal">
        <h3>{t('gist.title')}</h3>
        <p className="gist-hint">{t('gist.hint')}</p>

        <div className="form-row">
          <label htmlFor="gist-token">{t('gist.token')}</label>
          <input
            id="gist-token"
            type="password"
            autoComplete="off"
            value={token}
            placeholder={
              status?.tokenMasked
                ? `${t('gist.tokenKept')}:${status.tokenMasked}`
                : t('gist.tokenPlaceholder')
            }
            onChange={(e) => setToken(e.target.value)}
          />
        </div>
        <div className="form-row">
          <label htmlFor="gist-id">{t('gist.gistId')}</label>
          <input
            id="gist-id"
            type="text"
            value={gistId}
            placeholder={t('gist.gistIdPlaceholder')}
            onChange={(e) => setGistId(e.target.value)}
          />
        </div>

        <div className="gist-status">{status?.lastResult || t('gist.never')}</div>
        {dirty && <div className="form-hint">{t('gist.unsaved')}</div>}
        {msg && <div className={msg.ok ? 'form-success' : 'form-error'}>{msg.text}</div>}

        <div className="modal-actions">
          <button type="button" disabled={busy !== null} onClick={close}>
            {t('common.cancel')}
          </button>
          <button type="button" disabled={busy !== null} onClick={() => void save()}>
            {t('gist.save')}
          </button>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => setPendingPull(true)}
          >
            {t('gist.pull')}
          </button>
          <button
            type="button"
            className="primary"
            disabled={busy !== null}
            onClick={() => void run('push')}
          >
            {t('gist.push')}
          </button>
        </div>
      </Modal>
      <ConfirmDialog
        open={pendingPull}
        title={t('gist.pullConfirm')}
        onConfirm={async () => {
          setPendingPull(false);
          await run('pull');
        }}
        onCancel={() => setPendingPull(false)}
      />
    </>
  );
}
