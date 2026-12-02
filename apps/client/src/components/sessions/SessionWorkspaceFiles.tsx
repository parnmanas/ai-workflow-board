import React, { useEffect, useRef, useState } from 'react';
import { api, type ApiError, type SessionWorkspaceListing, type SessionWorkspaceTarget } from '../../api';
import { t } from '../../i18n/core';
import { Button, Modal } from '../common';
import { readFileAsBase64 } from '../chat/utils/attachments';

const maxFileBytes = 5 * 1024 * 1024;

function fileError(error: unknown): string {
  switch ((error as ApiError)?.code) {
    case 'file_exists': return t('A file with that name already exists. Choose a different name or folder.');
    case 'file_too_large': return t('Files must be 5 MiB or smaller.');
    case 'manager_outdated': return t('This Runtime Host needs an update to browse or upload workspace files.');
    case 'invalid_path': return t('This name or folder cannot be used for workspace files.');
    case 'path_denied': return t('This folder is unavailable to this session.');
    case 'not_found': return t('The session or folder could not be found.');
    default: return error instanceof Error ? error.message : t('요청에 실패했습니다');
  }
}

export default function SessionWorkspaceFiles({ target, onPick, onClose }: {
  target: SessionWorkspaceTarget;
  onPick: (path: string) => void;
  onClose: () => void;
}) {
  const [path, setPath] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [listing, setListing] = useState<SessionWorkspaceListing | null>(null);
  const [listError, setListError] = useState('');
  const [uploadError, setUploadError] = useState('');
  const [uploading, setUploading] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const upload = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setListing(null);
    setListError('');
    setUploadError('');
    api.listSessionWorkspace(target, path, controller.signal).then(result => {
      if (!controller.signal.aborted) setListing(result);
    }).catch(error => {
      if (!controller.signal.aborted) setListError(fileError(error));
    });
    return () => controller.abort();
  }, [target, path, attempt]);

  useEffect(() => () => upload.current?.abort(), []);

  async function uploadFile(file: File | undefined) {
    if (!file || !listing || listing.path !== path || upload.current) return;
    setUploadError('');
    if (file.size > maxFileBytes) { setUploadError(t('Files must be 5 MiB or smaller.')); return; }
    const controller = new AbortController();
    upload.current = controller;
    setUploading(file.name);
    try {
      const base64 = await readFileAsBase64(file);
      if (controller.signal.aborted) return;
      const result = await api.uploadSessionFile(target, { path, name: file.name, base64 }, controller.signal);
      if (!controller.signal.aborted) onPick(result.path);
    } catch (error) {
      if (!controller.signal.aborted) setUploadError(fileError(error));
    } finally {
      upload.current = null;
      if (!controller.signal.aborted) setUploading('');
    }
  }

  const current = listing?.path === path ? listing : null;
  return <Modal isOpen onClose={onClose} title={t('Workspace files')} maxWidth={600} scrollBody
    footer={<>
      <Button variant="ghost" onClick={onClose}>{t('Close')}</Button>
      <Button disabled={!current || !!uploading} title={t('Files must be 5 MiB or smaller.')} onClick={() => input.current?.click()}>
        {t('Upload from device')}
      </Button>
    </>}>
    <p className="session-files-instructions">{t('Open a folder to choose where to upload. Selecting or uploading a file adds its path to your prompt.')}</p>
    <div className="session-files-location">
      <code>{path ? './' + path : t('Working folder')}</code>
      {path && <Button variant="secondary" size="sm" disabled={!!uploading} onClick={() => setPath(path.split('/').slice(0, -1).join('/'))}>
        {t('Up one level')}
      </Button>}
    </div>
    {listError ? <div role="alert">{listError} <Button variant="secondary" size="sm" onClick={() => setAttempt(i => i + 1)}>{t('Retry')}</Button></div>
      : !current ? <div role="status">{t('Loading…')}</div>
      : <>
        {!current.entries.length && <p>{t('This folder is empty.')}</p>}
        <ul className="session-files-list">
          {current.entries.map(entry => {
            const relative = path ? path + '/' + entry.name : entry.name;
            const folder = entry.type === 'directory';
            return <li key={entry.name}><button type="button" disabled={!!uploading}
              aria-label={folder ? t('Open folder {0}', { 0: entry.name }) : t('Add {0} to prompt', { 0: entry.name })}
              onClick={() => folder ? setPath(relative) : onPick(relative)}>
              <span aria-hidden="true">{folder ? '📁' : '📄'}</span> {entry.name}
            </button></li>;
          })}
        </ul>
        {current.truncated && <p>{t('Only part of this folder is shown.')}</p>}
      </>}
    <input type="file" hidden ref={input} onChange={e => {
      const file = e.currentTarget.files?.[0];
      e.currentTarget.value = '';
      void uploadFile(file);
    }} />
    {uploading && <p role="status">{t('Uploading {0}…', { 0: uploading })}</p>}
    {uploadError && <p role="alert">{uploadError}</p>}
  </Modal>;
}
