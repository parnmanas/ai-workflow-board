import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api';
import type { Resource, Credential } from '../../types';
import { useToast } from '../../contexts/ToastContext';
import { tokens, alpha } from '../../tokens';
import { Button, Input, Modal, ConfirmDialog } from '../common';
import { TagChips, TagField, useTagFilter } from '../common/Tags';
import MediaLightbox from '../common/MediaLightbox';
import { relativeTime } from '../../utils/time';
import ResourceDetailPanel from './ResourceDetailPanel';
import { credentialsUsableBy } from './catalogOwner.logic';

// master/detail 레이아웃: 이 폭 미만이면 리스트만 보여주고 detail 은
// 풀폭 오버레이로 전환한다(반응형). 24px 패딩 컨테이너 안에서 리스트(좌)와
// detail(우)이 둘 다 쓸만하게 보이는 최소 폭.
const NARROW_BREAKPOINT = 720;

// Git 저장소는 더 이상 Resource 가 아니다 — Projects 화면(docs/tickets.md → Project)
// 이 같은 id 로 이어받았다. 여기서는 문서/이미지/링크만 다룬다.
const RESOURCE_TYPES = [
  { value: 'document', get label() { return translate('Document'); }, icon: 'D' },
  { value: 'image', get label() { return translate('Image'); }, icon: 'I' },
  { value: 'link', get label() { return translate('Link'); }, icon: 'L' },
  { value: 'comment_attachment', get label() { return translate('Comment Attachment'); }, icon: 'A' },
] as const;

// Types that the resource UI treats as "system-managed" — excluded from the
// default list and only shown when the user picks them via the type filter.
const HIDDEN_TYPES = new Set(['comment_attachment']);

function typeIcon(type: string): string {
  const found = RESOURCE_TYPES.find((t) => t.value === type);
  return found ? found.icon : 'L';
}

function typeLabel(type: string): string {
  const found = RESOURCE_TYPES.find((t) => t.value === type);
  return found ? found.label : type;
}

interface ResourceManagerProps {
  catalogMode?: boolean;
  /** Owner of new Resources: an Account id, or null for Global. Never a list filter. */
  createAccountId?: string | null;
  allScopes?: boolean;
  canManageGlobal?: boolean;
}

export default function ResourceManager({
  catalogMode = false,
  createAccountId = null,
  allScopes = false,
  canManageGlobal = false,
}: ResourceManagerProps) {
  useLocale();
  const { showToast } = useToast();
  const [showForm, setShowForm] = useState(false);
  const [editResource, setEditResource] = useState<Resource | null>(null);
  const [resources, setResources] = useState<Resource[]>([]);
  const [loading, setLoading] = useState(true);
  const [deleteTarget, setDeleteTarget] = useState<Resource | null>(null);
  const [saving, setSaving] = useState(false);
  const [filterType, setFilterType] = useState<string>('');
  // Default = 업로드(created_at) 최신순: 가장 최근에 올린 리소스가 맨 위.
  const [sortBy, setSortBy] = useState<'created_at' | 'updated_at' | 'name' | 'type'>('created_at');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');

  const [formName, setFormName] = useState('');
  const [formDescription, setFormDescription] = useState('');
  const [formType, setFormType] = useState<string>('link');
  const [formUrl, setFormUrl] = useState('');
  const [formContent, setFormContent] = useState('');
  const [formTags, setFormTags] = useState<string[]>([]);
  const [formFileData, setFormFileData] = useState('');
  const [formFileName, setFormFileName] = useState('');
  const [formFileMimetype, setFormFileMimetype] = useState('');
  const [formCredentialId, setFormCredentialId] = useState<string>('');
  const [formErrors, setFormErrors] = useState<{ name?: string }>({});
  const [credentials, setCredentials] = useState<Credential[]>([]);
  const [lightboxImage, setLightboxImage] = useState<{ src: string; alt: string; kind: 'image' | 'video' } | null>(null);

  // master/detail 선택 상태 + 컨테이너 폭 기반 반응형.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [isNarrow, setIsNarrow] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      setIsNarrow(w > 0 && w < NARROW_BREAKPOINT);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const loadResources = useCallback(async () => {
    setLoading(true);
    try {
      // No account_id: every accessible Account + Global, for both lists. The
      // credential picker narrows to what the edited Resource's owner can bind.
      const [list, creds] = await Promise.all([
        api.listResources(
          undefined,
          filterType || undefined,
          { by: sortBy, order: sortOrder },
          catalogMode && allScopes,
        ),
        api.listCredentials(undefined, {
          includeAllScopes: catalogMode && allScopes,
        }).catch(() => [] as Credential[]),
      ]);
      setResources(list);
      setCredentials(creds);
    } catch (err: any) {
      showToast(err?.message || translate('Failed to load resources'), 'error');
    } finally {
      setLoading(false);
    }
  }, [catalogMode, allScopes, filterType, sortBy, sortOrder, showToast]);

  useEffect(() => {
    loadResources();
  }, [loadResources]);

  useEffect(() => {
    if (!lightboxImage) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightboxImage(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [lightboxImage]);

  // 좁은 폭 detail 오버레이는 Esc 로 닫는다(lightbox 와 동일 패턴). 라이트박스가
  // 떠 있으면 그쪽 Esc 가 우선이므로 오버레이 닫기는 건너뛴다.
  useEffect(() => {
    if (!isNarrow || !selectedId || lightboxImage) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelectedId(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isNarrow, selectedId, lightboxImage]);

  const openResourceFile = (r: Resource) => {
    const mime = r.file_mimetype || '';
    // Treat as image when the mime says so, or when the user classified the
    // resource as 'image' — some older uploads landed with an empty mimetype
    // and would otherwise fall through to the octet-stream download branch.
    const isImage = mime.startsWith('image/') || (r.type === 'image' && !!r.file_data);
    const isVideo = mime.startsWith('video/');
    if (r.file_data && isImage) {
      const effectiveMime = mime.startsWith('image/') ? mime : 'image/png';
      setLightboxImage({ src: `data:${effectiveMime};base64,${r.file_data}`, alt: r.name, kind: 'image' });
      return;
    }
    if (r.file_data && isVideo) {
      setLightboxImage({ src: `data:${mime};base64,${r.file_data}`, alt: r.name, kind: 'video' });
      return;
    }
    if (r.file_data) {
      try {
        const bytes = Uint8Array.from(atob(r.file_data), (c) => c.charCodeAt(0));
        const blob = new Blob([bytes], { type: mime || 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        const win = window.open(url, '_blank');
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        if (!win) {
          const a = document.createElement('a');
          a.href = url;
          a.download = r.file_name || r.name;
          document.body.appendChild(a);
          a.click();
          a.remove();
        }
      } catch (err: any) {
        showToast(err?.message || translate('Failed to open file'), 'error');
      }
      return;
    }
    if (r.url) {
      window.open(r.url, '_blank', 'noopener,noreferrer');
    }
  };

  const { tag, shown, filter: tagFilter } = useTagFilter(resources, !loading);

  const startCreate = () => {
    setFormName('');
    setFormDescription('');
    setFormType('link');
    setFormUrl('');
    setFormContent('');
    setFormTags(tag ? [tag] : []);
    setFormFileData('');
    setFormFileName('');
    setFormFileMimetype('');
    setFormCredentialId('');
    setFormErrors({});
    setEditResource(null);
    setShowForm(true);
  };

  const startEdit = (resource: Resource) => {
    setFormName(resource.name);
    setFormDescription(resource.description || '');
    setFormType(resource.type || 'link');
    setFormUrl(resource.url || '');
    setFormContent(resource.content || '');
    setFormTags(resource.tags || []);
    setFormFileData(resource.file_data || '');
    setFormFileName(resource.file_name || '');
    setFormFileMimetype(resource.file_mimetype || '');
    setFormCredentialId(resource.credential_id || '');
    setFormErrors({});
    setEditResource(resource);
    setShowForm(true);
  };

  const cancelForm = () => {
    setShowForm(false);
    setEditResource(null);
    setFormErrors({});
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      const base64 = result.split(',')[1] || result;
      setFormFileData(base64);
      setFormFileName(file.name);
      setFormFileMimetype(file.type);
    };
    reader.readAsDataURL(file);
  };

  const handleSave = async () => {
    const errors: { name?: string } = {};
    if (!formName.trim()) errors.name = translate('Name is required.');
    if (Object.keys(errors).length > 0) {
      setFormErrors(errors);
      return;
    }

    setSaving(true);
    try {
      if (editResource) {
        await api.updateResource(editResource.id, {
          scope: editResource.scope,
          account_id: editResource.account_id,
          name: formName.trim(),
          description: formDescription,
          type: formType,
          url: formUrl,
          content: formContent,
          file_data: formFileData,
          file_name: formFileName,
          file_mimetype: formFileMimetype,
          tags: formTags,
          credential_id: formCredentialId || null,
        });
        showToast(translate('Resource updated.'), 'success');
      } else {
        await api.createResource({
          scope: createAccountId === null ? 'global' : 'account',
          account_id: createAccountId,
          credential_id: formCredentialId || null,
          name: formName.trim(),
          description: formDescription,
          type: formType,
          url: formUrl,
          content: formContent,
          file_data: formFileData,
          file_name: formFileName,
          file_mimetype: formFileMimetype,
          tags: formTags,
        });
        showToast(translate('Resource created.'), 'success');
      }
      setShowForm(false);
      setEditResource(null);
      await loadResources();
    } catch (err: any) {
      showToast(err?.message || translate('Failed to save resource'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    try {
      // The row's own owner — never the page's owner for new items.
      await api.deleteResource(deleteTarget.id, deleteTarget.account_id);
      showToast(translate('Resource deleted.'), 'success');
      if (selectedId === deleteTarget.id) setSelectedId(null);
      setDeleteTarget(null);
      await loadResources();
    } catch (err: any) {
      showToast(err?.message || translate('Failed to delete resource'), 'error');
    }
  };

  // Shared style for the toolbar filter/sort selects — keeps type filter and
  // the new sort controls visually uniform (티켓 통일감 요구).
  const filterSelectStyle: React.CSSProperties = {
    background: tokens.colors.surface,
    border: `1px solid ${tokens.colors.border}`,
    borderRadius: tokens.radii.md,
    padding: '4px 8px',
    color: tokens.colors.textStrong,
    fontSize: '12px',
    fontFamily: 'inherit',
  };

  const iconBadgeStyle = (type: string): React.CSSProperties => {
    const colorMap: Record<string, string> = {
      document: tokens.colors.warning,
      image: tokens.colors.accentLight,
      link: tokens.colors.textSecondary,
    };
    return {
      width: 28,
      height: 28,
      borderRadius: tokens.radii.md,
      background: alpha(colorMap[type] || tokens.colors.border, 0x20),
      color: colorMap[type] || tokens.colors.textSecondary,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      fontSize: '12px',
      fontWeight: 700,
      flexShrink: 0,
    };
  };

  // 현재 선택된 리소스 — 필터/삭제로 목록에서 빠지면 null 로 떨어져 우측이
  // 빈 상태로 돌아간다.
  const selectedResource = selectedId ? resources.find((r) => r.id === selectedId) || null : null;

  const renderListRow = (r: Resource) => {
    const selected = r.id === selectedId;
    return (
      <div
        key={r.id}
        role="button"
        tabIndex={0}
        aria-pressed={selected}
        data-testid={`resource-row-${r.id}`}
        onClick={() => setSelectedId(r.id)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setSelectedId(r.id);
          }
        }}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          padding: '10px 12px',
          cursor: 'pointer',
          borderLeft: `3px solid ${selected ? tokens.colors.accent : 'transparent'}`,
          background: selected ? tokens.colors.surfaceCard : 'transparent',
          borderBottom: `1px solid ${tokens.colors.border}`,
          outline: 'none',
        }}
        onMouseEnter={(e) => {
          if (!selected) (e.currentTarget as HTMLDivElement).style.background = `${alpha(tokens.colors.surfaceCard, 0x80)}`;
        }}
        onMouseLeave={(e) => {
          if (!selected) (e.currentTarget as HTMLDivElement).style.background = 'transparent';
        }}
      >
        <div style={iconBadgeStyle(r.type)}>{typeIcon(r.type)}</div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div
            style={{
              fontSize: 13,
              fontWeight: 600,
              color: tokens.colors.textStrong,
              lineHeight: 1.3,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {r.name}
          </div>
          <div
            style={{
              fontSize: 11,
              color: tokens.colors.textMuted,
              marginTop: 2,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {typeLabel(r.type)} · {relativeTime(r.updated_at || r.created_at)}
          </div>
          <TagChips tags={r.tags} style={{ marginTop: 5, color: tokens.colors.textSecondary }} />
        </div>
      </div>
    );
  };

  const emptyDetail = (
    <div
      style={{
        height: '100%',
        minHeight: 240,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        textAlign: 'center',
        color: tokens.colors.textMuted,
        padding: 24,
      }}
    >
      <div style={{ fontSize: 15, fontWeight: 700, color: tokens.colors.textSecondary, marginBottom: 6 }}>
        {translate('리소스를 선택하세요')}</div>
      <div style={{ fontSize: 12 }}>{translate('왼쪽 목록에서 리소스를 클릭하면 상세 정보가 여기에 표시됩니다.')}</div>
    </div>
  );

  const detailPanel = selectedResource ? (
    <ResourceDetailPanel
      // key=리소스 id: 선택이 바뀌면 패널을 remount 시켜 이전 리소스의 상태가 새
      // 리소스 위로 새지 않게 한다.
      key={selectedResource.id}
      resource={selectedResource}
      credentials={credentials}
      onEdit={startEdit}
      onDelete={setDeleteTarget}
      onPreview={openResourceFile}
      onClose={isNarrow ? () => setSelectedId(null) : undefined}
      showToast={showToast}
      onTags={async (tags) => {
        const saved = await api.updateResource(selectedResource.id, { scope: selectedResource.scope, account_id: selectedResource.account_id, tags });
        setResources((current) => current.map((r) => (r.id === saved.id ? { ...r, tags: saved.tags } : r)));
      }}
      canManage={selectedResource.scope !== 'global' || canManageGlobal}
    />
  ) : (
    emptyDetail
  );

  // The Resource's owner after saving: the row's own for an edit, the owner
  // picked for new items otherwise.
  const resourceFormOwner = editResource ? editResource.account_id : createAccountId;
  const availableCredentials = credentialsUsableBy(credentials, resourceFormOwner);

  return (
    <div ref={containerRef}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16, flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 13, color: tokens.colors.textMuted }}>{resources.length} {translate('resources')}</span>
          <select
            value={filterType}
            onChange={(e) => setFilterType(e.target.value)}
            style={filterSelectStyle}
            aria-label={translate('Filter by type')}
          >
            <option value="">{translate('All types')}</option>
            {RESOURCE_TYPES.map((t) => (
              <option key={t.value} value={t.value}>{t.label}</option>
            ))}
          </select>
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
            style={filterSelectStyle}
            aria-label={translate('Sort by')}
          >
            <option value="created_at">{translate('Sort: Uploaded')}</option>
            <option value="updated_at">{translate('Sort: Updated')}</option>
            <option value="name">{translate('Sort: Name')}</option>
            <option value="type">{translate('Sort: Type')}</option>
          </select>
          <select
            value={sortOrder}
            onChange={(e) => setSortOrder(e.target.value as typeof sortOrder)}
            style={filterSelectStyle}
            aria-label={translate('Sort order')}
          >
            <option value="desc">{sortBy === 'name' || sortBy === 'type' ? translate('Z → A') : translate('Newest first')}</option>
            <option value="asc">{sortBy === 'name' || sortBy === 'type' ? translate('A → Z') : translate('Oldest first')}</option>
          </select>
        </div>
        <Button variant="primary" size="md" onClick={startCreate}>{translate('+ New Resource')}</Button>
      </div>

      <div data-testid="resource-projects-hint" style={{ fontSize: 12, color: tokens.colors.textMuted, marginBottom: 12 }}>
        {translate('Git 저장소는 Resource 가 아니라')} <Link to="/projects" style={{ color: tokens.colors.accent }}>{translate('Projects')}</Link> {translate('에서 관리합니다 (브랜치·히스토리·파일, Host 별 클론 폴더 포함).')}</div>

      {tagFilter && <div style={{ marginBottom: 12 }}>{tagFilter}</div>}
      {loading ? (
        <div style={{ fontSize: '13px', color: tokens.colors.textSecondary, padding: 24 }}>{translate('Loading…')}</div>
      ) : resources.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '48px 24px' }}>
          <div style={{ fontSize: 18, fontWeight: 700, color: tokens.colors.textPrimary, marginBottom: 8 }}>{translate('No resources yet')}</div>
          <div style={{ fontSize: 13, color: tokens.colors.textSecondary }}>
            {translate('Add references like documents, images, or links.')}</div>
        </div>
      ) : (
        // master/detail 2-pane. 좁은 폭에서는 detail 을 풀폭 오버레이로 띄우고
        // 리스트는 단독 풀폭으로 보여 회귀 없이 동작한다.
        <div style={{ display: 'flex', gap: tokens.spacing.md, alignItems: 'flex-start' }}>
          <div
            style={{
              width: isNarrow ? '100%' : 320,
              flexShrink: 0,
              border: `1px solid ${tokens.colors.border}`,
              borderRadius: tokens.radii.md,
              overflow: 'hidden',
              background: tokens.colors.surface,
            }}
          >
            {shown.map(renderListRow)}
          </div>

          {!isNarrow && (
            <div
              style={{
                flex: 1,
                minWidth: 0,
                border: `1px solid ${tokens.colors.border}`,
                borderRadius: tokens.radii.md,
                background: tokens.colors.surfaceCard,
                padding: 20,
              }}
            >
              {detailPanel}
            </div>
          )}
        </div>
      )}

      {/* 좁은 폭: detail 풀폭 오버레이 */}
      {isNarrow && selectedResource && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={selectedResource.name}
          style={{
            position: 'fixed',
            inset: 0,
            background: tokens.colors.surface,
            zIndex: 9000,
            overflow: 'auto',
            padding: 20,
          }}
        >
          {detailPanel}
        </div>
      )}

      {/* Create/edit form modal */}
      <Modal
        isOpen={showForm}
        onClose={cancelForm}
        title={editResource ? translate('Edit Resource') : translate('New Resource')}
        maxWidth={560}
        footer={
          <>
            <Button variant="secondary" onClick={cancelForm} disabled={saving}>{translate('Cancel')}</Button>
            <Button variant="primary" onClick={handleSave} disabled={saving} loading={saving}>
              {translate('Save Resource')}</Button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 12 }}>
            <Input
              label={translate('Name')}
              value={formName}
              onChange={(e) => setFormName(e.target.value)}
              placeholder={translate('e.g. Design spec')}
              error={formErrors.name}
            />
            <div>
              <label style={{
                fontSize: tokens.typography.fontSizeXs,
                fontWeight: tokens.typography.fontWeightSemibold,
                color: tokens.colors.textMuted,
                textTransform: 'uppercase',
                display: 'block',
                marginBottom: tokens.spacing.xs,
              }}>{translate('Type')}</label>
              <select
                value={formType}
                onChange={(e) => setFormType(e.target.value)}
                style={{
                  width: '100%',
                  background: tokens.colors.surface,
                  border: `1px solid ${tokens.colors.border}`,
                  borderRadius: tokens.radii.md,
                  padding: '8px 10px',
                  color: tokens.colors.textStrong,
                  fontSize: '12px',
                  fontFamily: 'inherit',
                  boxSizing: 'border-box',
                }}
              >
                {RESOURCE_TYPES.map((t) => (
                  <option key={t.value} value={t.value}>{t.label}</option>
                ))}
              </select>
            </div>
          </div>

          <Input
            label={translate('Description')}
            value={formDescription}
            onChange={(e) => setFormDescription(e.target.value)}
            placeholder={translate('One-line summary')}
          />

          {formType === 'link' && (
            <Input
              label="URL"
              value={formUrl}
              onChange={(e) => setFormUrl(e.target.value)}
              placeholder="https://..."
            />
          )}

          {(formType === 'document' || formType === 'link') && (
            <div>
              <label style={{
                fontSize: tokens.typography.fontSizeXs,
                fontWeight: tokens.typography.fontWeightSemibold,
                color: tokens.colors.textMuted,
                textTransform: 'uppercase',
                display: 'block',
                marginBottom: tokens.spacing.xs,
              }}>{translate('Content')}</label>
              <textarea
                value={formContent}
                onChange={(e) => setFormContent(e.target.value)}
                placeholder={translate('Text content or notes...')}
                style={{
                  width: '100%',
                  background: tokens.colors.surface,
                  border: `1px solid ${tokens.colors.border}`,
                  borderRadius: tokens.radii.md,
                  padding: '8px 10px',
                  color: tokens.colors.textStrong,
                  fontSize: '12px',
                  outline: 'none',
                  boxSizing: 'border-box',
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                  lineHeight: 1.5,
                  resize: 'vertical',
                  minHeight: 120,
                }}
              />
            </div>
          )}

          {formType === 'image' && (
            <div>
              <label style={{
                fontSize: tokens.typography.fontSizeXs,
                fontWeight: tokens.typography.fontWeightSemibold,
                color: tokens.colors.textMuted,
                textTransform: 'uppercase',
                display: 'block',
                marginBottom: tokens.spacing.xs,
              }}>{translate('File Upload')}</label>
              <input
                type="file"
                accept="image/*"
                onChange={handleFileChange}
                style={{
                  fontSize: '12px',
                  color: tokens.colors.textStrong,
                }}
              />
              {formFileName && (
                <div style={{ fontSize: '11px', color: tokens.colors.textMuted, marginTop: 4 }}>
                  {formFileName}
                </div>
              )}
              {formFileData && (
                <img
                  src={`data:${formFileMimetype || 'image/png'};base64,${formFileData}`}
                  alt={translate('Preview')}
                  style={{ maxWidth: '100%', maxHeight: 160, marginTop: 8, borderRadius: tokens.radii.sm, objectFit: 'contain' }}
                />
              )}
              <div style={{ marginTop: 8 }}>
                <Input
                  label={translate('Or paste image URL')}
                  value={formUrl}
                  onChange={(e) => setFormUrl(e.target.value)}
                  placeholder="https://example.com/image.png"
                />
              </div>
            </div>
          )}

          {availableCredentials.length > 0 && (
            <div>
              <label style={{
                fontSize: tokens.typography.fontSizeXs,
                fontWeight: tokens.typography.fontWeightSemibold,
                color: tokens.colors.textMuted,
                textTransform: 'uppercase',
                display: 'block',
                marginBottom: tokens.spacing.xs,
              }}>{translate('Credential')}</label>
              <div style={{ fontSize: '11px', color: tokens.colors.textMuted, marginBottom: 4 }}>
                {translate('Optional — used for authenticated access (e.g. GitHub sync)')}</div>
              <select
                value={formCredentialId}
                onChange={(e) => setFormCredentialId(e.target.value)}
                style={{
                  width: '100%',
                  background: tokens.colors.surface,
                  border: `1px solid ${tokens.colors.border}`,
                  borderRadius: tokens.radii.md,
                  padding: '8px 10px',
                  color: tokens.colors.textStrong,
                  fontSize: '12px',
                  fontFamily: 'inherit',
                  boxSizing: 'border-box',
                }}
              >
                <option value="">{translate('None')}</option>
                {availableCredentials.map((c) => (
                  <option key={c.id} value={c.id}>{c.name} ({c.provider})</option>
                ))}
              </select>
            </div>
          )}

          <TagField kind="resource" label={translate('Tags')} value={formTags} onChange={setFormTags} />
        </div>
      </Modal>

      {/* Delete confirmation */}
      <ConfirmDialog
        isOpen={!!deleteTarget}
        title={translate('Delete resource?')}
        confirmLabel={translate('Delete Resource')}
        message={deleteTarget ? translate('{0} will be permanently removed.', { 0: deleteTarget.name }) : undefined}
        onConfirm={handleConfirmDelete}
        onCancel={() => setDeleteTarget(null)}
      />

      {lightboxImage && (
        <MediaLightbox
          items={[{ src: lightboxImage.src, kind: lightboxImage.kind, caption: lightboxImage.alt, filename: lightboxImage.alt }]}
          index={0}
          onIndexChange={() => {}}
          onClose={() => setLightboxImage(null)}
        />
      )}
    </div>
  );
}
