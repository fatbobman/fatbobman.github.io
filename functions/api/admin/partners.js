/**
 * Partner Pool Management API
 *
 * 需要管理员登录。数据存放在 KV 键 adsPartners，
 * 与 adsSchedule（已售档期）分开，避免后台导入档期时覆盖合作方。
 *
 * GET    /api/admin/partners                 列出全部合作方 + 设置
 * POST   /api/admin/partners                 新建合作方
 * PUT    /api/admin/partners                 更新合作方（body.id）
 * PUT    /api/admin/partners?action=settings 更新全局设置
 * DELETE /api/admin/partners?id=<id>         删除合作方
 */

import { requireAuth } from '../../_shared/auth.js';
import { getKV } from '../../_shared/mock-kv.js';
import {
  PARTNERS_KEY,
  PARTNER_DATA_VERSION,
  emptyPartnersData,
  normalizeSettings,
  parsePartnersData,
  validatePartner,
} from '../../_shared/partners.js';

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

async function readPartners(kv) {
  const raw = await kv.get(PARTNERS_KEY, { type: 'text' });
  return parsePartnersData(raw) || emptyPartnersData();
}

async function writePartners(kv, data) {
  const payload = {
    settings: normalizeSettings(data.settings),
    partners: data.partners,
    metadata: {
      lastUpdated: new Date().toISOString(),
      version: PARTNER_DATA_VERSION,
    },
  };
  await kv.put(PARTNERS_KEY, JSON.stringify(payload));
  return payload;
}

export async function onRequest(context) {
  const { request, env } = context;

  const authError = await requireAuth(request, env);
  if (authError) return authError;

  const kv = await getKV(env, true);
  const url = new URL(request.url);
  const action = url.searchParams.get('action');

  try {
    if (request.method === 'GET') {
      const data = await readPartners(kv);
      return json({
        success: true,
        data,
        count: data.partners.length,
        timestamp: new Date().toISOString(),
      });
    }

    // 一次性迁移：把 adsSchedule.default（旧的周报订阅广告）复制成合作方 weekly
    if (request.method === 'POST' && action === 'seed-weekly') {
      const adsRaw = await kv.get('adsSchedule', { type: 'text' });
      let legacy = null;
      try {
        const ads = adsRaw ? JSON.parse(adsRaw) : null;
        legacy = ads && ads.default;
      } catch {
        legacy = null;
      }
      if (!legacy || !legacy.zh || !legacy.en) {
        return json({ error: '找不到旧的默认广告（adsSchedule.default）' }, 400);
      }

      const data = await readPartners(kv);
      if (data.partners.some((partner) => partner.id === 'weekly')) {
        return json({ error: '合作方 weekly 已存在' }, 409);
      }

      const toVariants = (source, lang) => {
        const list = Array.isArray(source) ? source : [source];
        return list.filter(Boolean).map((variant) => ({
          ...variant,
          label: variant.label || variant.badge || (lang === 'zh' ? '周报 · Weekly' : 'Weekly'),
        }));
      };

      const weekly = {
        id: 'weekly',
        name: "Fatbobman's Swift Weekly",
        status: 'active',
        weight: 1,
        commission: '',
        payoutUrl: '',
        contact: '',
        notes: '自家周报订阅（由 adsSchedule.default 迁移）；合作方接入后停用或降权。',
        variants: {
          zh: toVariants(legacy.zh, 'zh'),
          en: toVariants(legacy.en, 'en'),
        },
      };

      const validation = validatePartner(weekly, []);
      if (!validation.valid) {
        return json({ error: '迁移校验失败', details: validation.errors }, 400);
      }

      data.partners.push({ ...validation.partner, createdAt: new Date().toISOString() });
      const saved = await writePartners(kv, data);
      return json({ success: true, data: saved, message: '已导入周报订阅' }, 201);
    }

    if (request.method === 'POST') {
      const body = await request.json();
      const data = await readPartners(kv);
      const existingIds = data.partners.map((partner) => partner.id);
      const validation = validatePartner(body, existingIds);

      if (!validation.valid) {
        return json({ error: '合作方数据校验失败', details: validation.errors }, 400);
      }

      data.partners.push({ ...validation.partner, createdAt: new Date().toISOString() });
      const saved = await writePartners(kv, data);

      return json({ success: true, data: saved, message: '合作方已创建' }, 201);
    }

    if (request.method === 'PUT') {
      const body = await request.json();

      if (action === 'settings') {
        const data = await readPartners(kv);
        data.settings = normalizeSettings({ ...data.settings, ...body });
        const saved = await writePartners(kv, data);
        return json({ success: true, data: saved.settings, message: '设置已保存' });
      }

      const id = body.id;
      if (!id) {
        return json({ error: '缺少 id' }, 400);
      }

      const data = await readPartners(kv);
      const index = data.partners.findIndex((partner) => partner.id === id);
      if (index === -1) {
        return json({ error: '合作方不存在: ' + id }, 404);
      }

      const existingIds = data.partners.map((partner) => partner.id).filter((existing) => existing !== id);

      const validation = validatePartner(body, existingIds);
      if (!validation.valid) {
        return json({ error: '合作方数据校验失败', details: validation.errors }, 400);
      }

      // 保留原始创建时间与 id（编辑时 id 不可改，改了等于新建）
      data.partners[index] = {
        ...data.partners[index],
        ...validation.partner,
        id,
        createdAt: data.partners[index].createdAt || new Date().toISOString(),
      };

      const saved = await writePartners(kv, data);
      return json({ success: true, data: saved, message: '合作方已更新' });
    }

    if (request.method === 'DELETE') {
      const id = url.searchParams.get('id');
      if (!id) {
        return json({ error: '缺少查询参数 id' }, 400);
      }

      const data = await readPartners(kv);
      const index = data.partners.findIndex((partner) => partner.id === id);
      if (index === -1) {
        return json({ error: '合作方不存在: ' + id }, 404);
      }

      data.partners.splice(index, 1);
      const saved = await writePartners(kv, data);
      return json({ success: true, data: saved, message: '合作方已删除' });
    }

    return json({ error: 'Method not allowed' }, 405);
  } catch (error) {
    return json({ error: error.message }, 500);
  }
}
