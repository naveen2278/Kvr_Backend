export interface EmailAttachmentPayload {
  fileName: string;
  mimeType: string;
  base64Data: string;
}

export interface SendProviderEmailParams {
  accessToken: string;
  fromEmail: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  message: string;
  attachments: EmailAttachmentPayload[];
}

export function getBackendBaseUrl(reqOrigin?: string): string {
  return (
    process.env.BACKEND_PUBLIC_URL ||
    reqOrigin ||
    `http://localhost:${process.env.PORT || 5000}`
  ).replace(/\/+$/, '');
}

export function getGmailConfig(backendBaseUrl: string) {
  return {
    clientId: process.env.GOOGLE_CLIENT_ID || '',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
    redirectUri: process.env.GOOGLE_REDIRECT_URI || `${backendBaseUrl}/api/file-sender/email/callback/gmail`,
  };
}

export function getOutlookConfig(backendBaseUrl: string) {
  const tenant = process.env.MICROSOFT_TENANT_ID || 'common';
  return {
    clientId: process.env.MICROSOFT_CLIENT_ID || '',
    clientSecret: process.env.MICROSOFT_CLIENT_SECRET || '',
    tenant,
    redirectUri: process.env.MICROSOFT_REDIRECT_URI || `${backendBaseUrl}/api/file-sender/email/callback/outlook`,
  };
}

export function buildGmailAuthUrl(backendBaseUrl: string, state: string): string {
  const cfg = getGmailConfig(backendBaseUrl);
  if (!cfg.clientId) {
    throw new Error('Gmail OAuth is not configured on the server (missing GOOGLE_CLIENT_ID).');
  }
  const params = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    response_type: 'code',
    access_type: 'offline',
    prompt: 'consent',
    scope: [
      'https://www.googleapis.com/auth/gmail.send',
      'https://www.googleapis.com/auth/userinfo.email',
    ].join(' '),
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export function buildOutlookAuthUrl(backendBaseUrl: string, state: string): string {
  const cfg = getOutlookConfig(backendBaseUrl);
  if (!cfg.clientId) {
    throw new Error('Microsoft Outlook OAuth is not configured on the server (missing MICROSOFT_CLIENT_ID).');
  }
  const params = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    response_type: 'code',
    response_mode: 'query',
    scope: 'offline_access User.Read Mail.Send',
    state,
  });
  return `https://login.microsoftonline.com/${cfg.tenant}/oauth2/v2.0/authorize?${params.toString()}`;
}

export async function exchangeGmailCode(backendBaseUrl: string, code: string) {
  const cfg = getGmailConfig(backendBaseUrl);
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: cfg.redirectUri,
      grant_type: 'authorization_code',
    }),
  });
  const data: any = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || 'Failed to exchange Gmail authorization code');
  }
  const userRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${data.access_token}` },
  });
  const userInfo: any = await userRes.json();
  return {
    accessToken: String(data.access_token),
    refreshToken: data.refresh_token ? String(data.refresh_token) : null,
    expiresIn: Number(data.expires_in || 3600),
    email: String(userInfo.email || ''),
  };
}

export async function exchangeOutlookCode(backendBaseUrl: string, code: string) {
  const cfg = getOutlookConfig(backendBaseUrl);
  const res = await fetch(`https://login.microsoftonline.com/${cfg.tenant}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: cfg.redirectUri,
      grant_type: 'authorization_code',
    }),
  });
  const data: any = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || 'Failed to exchange Outlook authorization code');
  }
  const meRes = await fetch('https://graph.microsoft.com/v1.0/me', {
    headers: { Authorization: `Bearer ${data.access_token}` },
  });
  const meInfo: any = await meRes.json();
  return {
    accessToken: String(data.access_token),
    refreshToken: data.refresh_token ? String(data.refresh_token) : null,
    expiresIn: Number(data.expires_in || 3600),
    email: String(meInfo.mail || meInfo.userPrincipalName || ''),
  };
}

export async function refreshGmailToken(backendBaseUrl: string, refreshToken: string) {
  const cfg = getGmailConfig(backendBaseUrl);
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      refresh_token: refreshToken,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      grant_type: 'refresh_token',
    }),
  });
  const data: any = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || 'Gmail token refresh failed; please reconnect Gmail.');
  }
  return {
    accessToken: String(data.access_token),
    expiresIn: Number(data.expires_in || 3600),
  };
}

export async function refreshOutlookToken(backendBaseUrl: string, refreshToken: string) {
  const cfg = getOutlookConfig(backendBaseUrl);
  const res = await fetch(`https://login.microsoftonline.com/${cfg.tenant}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      refresh_token: refreshToken,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      grant_type: 'refresh_token',
      scope: 'offline_access User.Read Mail.Send',
    }),
  });
  const data: any = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || 'Outlook token refresh failed; please reconnect Outlook.');
  }
  return {
    accessToken: String(data.access_token),
    refreshToken: data.refresh_token ? String(data.refresh_token) : refreshToken,
    expiresIn: Number(data.expires_in || 3600),
  };
}

function buildMimeWithAttachments(params: SendProviderEmailParams): string {
  const boundary = `kvr_boundary_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const lines: string[] = [
    `From: ${params.fromEmail}`,
    `To: ${params.to.join(', ')}`,
    ...(params.cc && params.cc.length > 0 ? [`Cc: ${params.cc.join(', ')}`] : []),
    ...(params.bcc && params.bcc.length > 0 ? [`Bcc: ${params.bcc.join(', ')}`] : []),
    `Subject: ${params.subject}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: 7bit',
    '',
    params.message,
    '',
  ];

  for (const att of params.attachments) {
    const cleanBase64 = att.base64Data.replace(/^data:[^;]+;base64,/, '');
    const wrapped = cleanBase64.match(/.{1,76}/g)?.join('\r\n') || cleanBase64;
    lines.push(
      `--${boundary}`,
      `Content-Type: ${att.mimeType || 'application/octet-stream'}; name="${att.fileName}"`,
      `Content-Disposition: attachment; filename="${att.fileName}"`,
      'Content-Transfer-Encoding: base64',
      '',
      wrapped,
      ''
    );
  }

  lines.push(`--${boundary}--`);
  return lines.join('\r\n');
}

export async function sendViaGmail(params: SendProviderEmailParams): Promise<{ messageId: string }> {
  const rawMime = buildMimeWithAttachments(params);
  const encoded = Buffer.from(rawMime, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

  const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ raw: encoded }),
  });
  const data: any = await res.json();
  if (!res.ok) {
    throw new Error(data?.error?.message || 'Gmail API failed to send email');
  }
  return { messageId: String(data.id || '') };
}

export async function sendViaOutlook(params: SendProviderEmailParams): Promise<{ messageId: string }> {
  const mapRecipients = (list?: string[]) =>
    (list || []).filter(Boolean).map((addr) => ({ emailAddress: { address: addr } }));

  const payload = {
    message: {
      subject: params.subject,
      body: {
        contentType: 'Text',
        content: params.message,
      },
      toRecipients: mapRecipients(params.to),
      ...(params.cc && params.cc.length > 0 ? { ccRecipients: mapRecipients(params.cc) } : {}),
      ...(params.bcc && params.bcc.length > 0 ? { bccRecipients: mapRecipients(params.bcc) } : {}),
      attachments: params.attachments.map((att) => ({
        '@odata.type': '#microsoft.graph.fileAttachment',
        name: att.fileName,
        contentType: att.mimeType || 'application/octet-stream',
        contentBytes: att.base64Data.replace(/^data:[^;]+;base64,/, ''),
      })),
    },
    saveToSentItems: true,
  };

  const res = await fetch('https://graph.microsoft.com/v1.0/me/sendMail', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errText = await res.text();
    let msg = 'Microsoft Graph API failed to send email';
    try {
      const parsed = JSON.parse(errText);
      msg = parsed?.error?.message || msg;
    } catch {}
    throw new Error(msg);
  }
  return { messageId: `outlook_${Date.now()}` };
}
