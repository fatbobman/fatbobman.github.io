/**
 * Admin Logout API
 * POST /api/admin/logout
 *
 * HttpOnly cookie 无法用 document.cookie 清除，必须由服务端下发过期 Set-Cookie。
 */

import { clearSessionCookie } from '../../_shared/auth.js';

export async function onRequest(context) {
  const { request } = context;
  return new Response(JSON.stringify({ success: true }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Set-Cookie': clearSessionCookie(request),
    },
  });
}
