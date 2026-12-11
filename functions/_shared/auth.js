/**
 * Authentication utilities for Edge Functions
 *
 * Session cookie is a signed token: session.<base64url(payload)>.<hmac>
 * - payload: { exp: <ms timestamp> }
 * - signature: HMAC-SHA256(payload, ADMIN_PASSWORD | ADMIN_SECRET)
 *
 * 2026-12：早期实现只检查 cookie 是否以 "session_" 开头，任何人伪造 cookie
 * 都能调用管理员接口。现在改为签名校验，旧 cookie 会在下次登录时自动失效。
 */

// Session duration: 24 hours
const SESSION_DURATION = 24 * 60 * 60 * 1000;
const SESSION_COOKIE = 'admin_session';

// Only used when neither ADMIN_SECRET nor ADMIN_PASSWORD is configured (local dev)
const FALLBACK_SECRET = 'fatblog-local-dev-secret';

// Admin password fallback for local development
const ADMIN_PASSWORD = 'your-secure-password-here';

function getSecret(env) {
  return (env && (env.ADMIN_SECRET || env.ADMIN_PASSWORD)) || FALLBACK_SECRET;
}

function base64UrlEncodeBytes(bytes) {
  const arr = new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < arr.length; i += 1) {
    binary += String.fromCharCode(arr[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlEncodeText(text) {
  return base64UrlEncodeBytes(new TextEncoder().encode(text));
}

function base64UrlDecodeText(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

async function sign(payload, secret) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return base64UrlEncodeBytes(signature);
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function parseCookies(request) {
  const cookieHeader = request.headers.get('Cookie');
  if (!cookieHeader) return {};
  return Object.fromEntries(
    cookieHeader.split(';').map((part) => {
      const index = part.indexOf('=');
      if (index === -1) return [part.trim(), ''];
      return [part.slice(0, index).trim(), part.slice(index + 1).trim()];
    })
  );
}

/**
 * Verify password
 */
export function verifyPassword(password, envPassword) {
  const correctPassword = envPassword || ADMIN_PASSWORD;
  return typeof password === 'string' && password.length > 0 && password === correctPassword;
}

/**
 * Create a signed session token
 */
export async function createSessionToken(env) {
  const payload = base64UrlEncodeText(JSON.stringify({ exp: Date.now() + SESSION_DURATION }));
  const signature = await sign(payload, getSecret(env));
  return `session.${payload}.${signature}`;
}

/**
 * Create session cookie
 * Secure 只在非本地域名时添加，否则 http://localhost 下浏览器会直接丢弃 cookie，
 * 导致本地调试登录成功却始终处于未登录状态。
 */
export function createSessionCookie(token, request) {
  const expires = new Date(Date.now() + SESSION_DURATION);
  const secure = isLocalRequest(request) ? '' : '; Secure';
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly${secure}; SameSite=Strict; Expires=${expires.toUTCString()}`;
}

/**
 * Verify session from request
 */
export async function verifySession(request, env) {
  const cookies = parseCookies(request);
  const token = cookies[SESSION_COOKIE];
  if (!token) return false;

  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'session') return false;

  const payload = parts[1];
  const signature = parts[2];
  const expected = await sign(payload, getSecret(env));
  if (!timingSafeEqual(signature, expected)) return false;

  try {
    const data = JSON.parse(base64UrlDecodeText(payload));
    return typeof data.exp === 'number' && data.exp > Date.now();
  } catch {
    return false;
  }
}

/**
 * Clear session cookie
 */
export function clearSessionCookie(request) {
  const secure = isLocalRequest(request) ? '' : '; Secure';
  return `${SESSION_COOKIE}=; Path=/; HttpOnly${secure}; SameSite=Strict; Max-Age=0`;
}

function isLocalRequest(request) {
  try {
    const hostname = request ? new URL(request.url).hostname : '';
    return ['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(hostname);
  } catch {
    return false;
  }
}

/**
 * Middleware: require authentication
 * @returns {Promise<Response|null>} 401 response when unauthenticated, null when OK
 */
export async function requireAuth(request, env) {
  if (await verifySession(request, env)) return null;
  return new Response(JSON.stringify({ error: 'Unauthorized' }), {
    status: 401,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}
