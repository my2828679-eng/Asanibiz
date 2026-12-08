/**
 * Authenticated API Client for AsaniBiz (Express Preview & Cloudflare Workers).
 * Manages signed business session tokens, HttpOnly cookie credentials, automatic session
 * bootstrap, PIN-lock challenge events, and R2 / AI Munshi document calls.
 */

export interface BusinessSessionState {
  businessId: string;
  token: string;
  expiresAt?: string;
  pinProtected?: boolean;
}

const BUSINESS_SESSION_STORAGE_KEY = 'asanibiz_business_session_v1';

type PinRequiredListener = (businessId: string) => void;
const pinRequiredListeners = new Set<PinRequiredListener>();

export function onPinRequired(listener: PinRequiredListener): () => void {
  pinRequiredListeners.add(listener);
  return () => {
    pinRequiredListeners.delete(listener);
  };
}

function notifyPinRequired(businessId: string) {
  for (const fn of pinRequiredListeners) {
    try {
      fn(businessId);
    } catch {
      // ignore listener error
    }
  }
}

export function getStoredBusinessSession(expectedBusinessId?: string): BusinessSessionState | null {
  try {
    const raw = localStorage.getItem(BUSINESS_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as BusinessSessionState;
    if (!parsed?.token || !parsed?.businessId) return null;
    if (expectedBusinessId && parsed.businessId !== expectedBusinessId) return null;
    if (parsed.expiresAt && new Date(parsed.expiresAt).getTime() <= Date.now() + 30_000) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function saveBusinessSession(session: BusinessSessionState): void {
  try {
    localStorage.setItem(BUSINESS_SESSION_STORAGE_KEY, JSON.stringify(session));
  } catch {
    // ignore storage errors
  }
}

export function clearBusinessSession(): void {
  try {
    localStorage.removeItem(BUSINESS_SESSION_STORAGE_KEY);
  } catch {
    // ignore
  }
}

let inFlightSessionPromise: Promise<{
  ok: boolean;
  token?: string;
  pinRequired?: boolean;
  error?: string;
}> | null = null;

export async function ensureBusinessSession(params: {
  businessId: string;
  name?: string;
  ownerName?: string;
  phone?: string;
  businessType?: string;
  preferredLanguage?: string;
  pin?: string;
  forceRefresh?: boolean;
}): Promise<{ ok: boolean; token?: string; pinRequired?: boolean; error?: string }> {
  const businessId = params.businessId || 'biz_default';

  if (!params.forceRefresh && !params.pin) {
    const cached = getStoredBusinessSession(businessId);
    if (cached?.token) {
      return { ok: true, token: cached.token };
    }
  }

  if (inFlightSessionPromise && !params.pin) {
    return inFlightSessionPromise;
  }

  const run = async () => {
    try {
      const res = await fetch('/api/auth/session', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'x-business-id': businessId,
        },
        body: JSON.stringify({
          businessId,
          name: params.name,
          ownerName: params.ownerName,
          phone: params.phone,
          businessType: params.businessType,
          preferredLanguage: params.preferredLanguage,
          ...(params.pin ? { pin: params.pin } : {}),
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success && data.sessionToken) {
        saveBusinessSession({
          businessId: data.businessId || businessId,
          token: data.sessionToken,
          expiresAt: data.expiresAt,
          pinProtected: Boolean(data.pinProtected),
        });
        return { ok: true, token: data.sessionToken as string };
      }

      if (res.status === 401 && data.pinRequired) {
        notifyPinRequired(businessId);
        return {
          ok: false,
          pinRequired: true,
          error: data.error || 'Shop security PIN verification required.',
        };
      }

      return {
        ok: false,
        error: data.error || 'Unable to establish authenticated session.',
      };
    } catch (err: any) {
      return {
        ok: false,
        error: err?.message || 'Network unavailable',
      };
    } finally {
      inFlightSessionPromise = null;
    }
  };

  inFlightSessionPromise = run();
  return inFlightSessionPromise;
}

export async function verifyPinAndIssueSession(
  businessId: string,
  pin: string
): Promise<{ success: boolean; error?: string; sessionToken?: string }> {
  const res = await fetch('/api/auth/pin-verify', {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'x-business-id': businessId,
      ...(getStoredBusinessSession(businessId)?.token
        ? { Authorization: `Bearer ${getStoredBusinessSession(businessId)!.token}` }
        : {}),
    },
    body: JSON.stringify({ businessId, pin }),
  });

  const data = await res.json().catch(() => ({}));
  if (res.ok && data.success) {
    if (data.sessionToken) {
      saveBusinessSession({
        businessId: data.businessId || businessId,
        token: data.sessionToken,
        expiresAt: data.expiresAt,
        pinProtected: true,
      });
    }
    return { success: true, sessionToken: data.sessionToken };
  }
  return {
    success: false,
    error: data.error || 'Ghalat PIN / Wrong PIN',
  };
}

export async function setShopPinAuthenticated(
  businessId: string,
  pin: string
): Promise<{ success: boolean; error?: string }> {
  const res = await apiFetch('/api/auth/pin-set', {
    method: 'POST',
    businessId,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin }),
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok && data.success) {
    if (data.sessionToken) {
      saveBusinessSession({
        businessId: data.businessId || businessId,
        token: data.sessionToken,
        expiresAt: data.expiresAt,
        pinProtected: true,
      });
    }
    return { success: true };
  }
  return {
    success: false,
    error: data.error || 'Failed to update security PIN',
  };
}

export async function apiFetch(
  url: string,
  options: RequestInit & {
    businessId?: string;
    skipAutoAuth?: boolean;
    profileHint?: {
      name?: string;
      ownerName?: string;
      phone?: string;
      businessType?: string;
      preferredLanguage?: string;
    };
  } = {}
): Promise<Response> {
  const businessId = options.businessId || 'biz_default';

  if (!options.skipAutoAuth) {
    await ensureBusinessSession({
      businessId,
      ...options.profileHint,
    });
  }

  const buildHeaders = (token?: string): Headers => {
    const headers = new Headers(options.headers || {});
    headers.set('x-business-id', businessId);
    const activeToken = token || getStoredBusinessSession(businessId)?.token;
    if (activeToken && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${activeToken}`);
    }
    return headers;
  };

  let res = await fetch(url, {
    ...options,
    credentials: 'include',
    headers: buildHeaders(),
  });

  if (res.status === 401 && !options.skipAutoAuth) {
    const clone = res.clone();
    const errJson = await clone.json().catch(() => ({}));
    if (errJson?.pinRequired) {
      notifyPinRequired(businessId);
      return res;
    }

    const refreshed = await ensureBusinessSession({
      businessId,
      ...options.profileHint,
      forceRefresh: true,
    });
    if (refreshed.ok && refreshed.token) {
      res = await fetch(url, {
        ...options,
        credentials: 'include',
        headers: buildHeaders(refreshed.token),
      });
    }
  }

  return res;
}

export async function uploadFileToR2(params: {
  businessId: string;
  file?: File | Blob;
  base64Data?: string;
  filename: string;
  mimeType?: string;
  folder: 'documents' | 'receipts' | 'logos' | 'products' | 'backups';
  sourceChannel:
    | 'paperclip_gallery'
    | 'paperclip_camera'
    | 'paperclip_pdf'
    | 'paperclip_document'
    | 'receipt_scanner'
    | 'logo'
    | 'product_photo'
    | 'backup';
  documentType?: string;
}): Promise<{
  success: boolean;
  attachmentId: string;
  key: string;
  url: string;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
}> {
  if (params.file) {
    const form = new FormData();
    form.append('file', params.file, params.filename);
    form.append('filename', params.filename);
    form.append('mimeType', params.mimeType || params.file.type || 'image/jpeg');
    form.append('folder', params.folder);
    form.append('sourceChannel', params.sourceChannel);
    if (params.documentType) form.append('documentType', params.documentType);
    form.append('businessId', params.businessId);

    const res = await apiFetch('/api/storage/upload', {
      method: 'POST',
      businessId: params.businessId,
      body: form,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Upload to R2 failed');
    }
    return data;
  }

  const res = await apiFetch('/api/storage/upload', {
    method: 'POST',
    businessId: params.businessId,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      base64Data: params.base64Data,
      filename: params.filename,
      mimeType: params.mimeType || 'image/jpeg',
      folder: params.folder,
      sourceChannel: params.sourceChannel,
      documentType: params.documentType || 'unknown',
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) {
    throw new Error(data.error || 'Upload to R2 failed');
  }
  return data;
}

export async function fetchProtectedR2ObjectUrl(keyOrUrl: string, businessId: string): Promise<string | null> {
  try {
    const url = keyOrUrl.startsWith('/api/storage/')
      ? keyOrUrl
      : `/api/storage/file?key=${encodeURIComponent(keyOrUrl)}`;
    const res = await apiFetch(url, { method: 'GET', businessId });
    if (!res.ok) return null;
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

export async function deleteR2File(key: string, businessId: string): Promise<{ success: boolean; error?: string }> {
  const res = await apiFetch(`/api/storage/file?key=${encodeURIComponent(key)}`, {
    method: 'DELETE',
    businessId,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) {
    return { success: false, error: data.error || 'Failed to delete stored object' };
  }
  return { success: true };
}

export async function exportCloudBackupApi(businessId: string, saveToR2 = true) {
  const res = await apiFetch(`/api/backups/export?saveToR2=${saveToR2 ? 'true' : 'false'}`, {
    method: 'GET',
    businessId,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) {
    throw new Error(data.error || 'Backup export failed');
  }
  return data;
}

export async function listCloudBackupsApi(businessId: string) {
  const res = await apiFetch('/api/backups/list', {
    method: 'GET',
    businessId,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) {
    throw new Error(data.error || 'Failed to list cloud backups');
  }
  return data.backups || [];
}

export async function restoreCloudBackupApi(
  businessId: string,
  payload: { r2Key?: string; backup?: Record<string, any>; createdBy?: string }
) {
  const res = await apiFetch('/api/backups/restore', {
    method: 'POST',
    businessId,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) {
    throw new Error(data.error || 'Backup restore failed');
  }
  return data;
}
