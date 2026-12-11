/**
 * Unified Dynamic Advertisement Endpoint
 *
 * 读取 KV 中的两类数据：
 *   - adsSchedule：售出的商务档期（按 UTC 日期）
 *   - adsPartners：无档期时轮换的合作方池（默认位改成商务合作/联盟）
 *
 * 选择顺序：
 *   1. ?partnerId=<id>  预览强制指定合作方（忽略档期）
 *   2. 当前 UTC 日期命中的已售档期
 *   3. 合作方池（先用客户端传来的 ?partner 提示，没有则按 6 小时时间窗确定性挑选）
 *   4. 旧 default 广告（合作方池尚未启用时兼容）
 *   5. 空
 *
 * Query parameters:
 *   - lang: zh | en (required)
 *   - version: 1 (card) | 2 (inline), default 1
 *   - partner: 客户端已选的合作方 id（提示，不越过已售档期）
 *   - partnerId: 强制指定合作方（预览用，越过档期）
 *   - mode=pool: 返回可选的合作方列表 JSON（公开，不含内部分成信息）
 *   - sponsorId / scheduleId / adId=default: 旧的预览参数
 *   - design: 'fb' 渲染新版标记
 */

import { getKV } from '../_shared/mock-kv.js';
import { renderAdByStyle } from '../_shared/ad-renderer.js';
import {
  PARTNERS_KEY,
  parsePartnersData,
  publicPool,
  activePartners,
  variantFor,
  pickDeterministic,
  findPartner,
  withPartnerLabel,
} from '../_shared/partners.js';

const ADS_KEY = 'adsSchedule';
const BUILD_NUMBER = '20261211-01';

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);

  // Get query parameters
  const lang = url.searchParams.get('lang') || 'zh';
  const requestedVersion = parseInt(url.searchParams.get('version') || '1');
  const requestedSponsorId = url.searchParams.get('sponsorId');
  const requestedScheduleId = url.searchParams.get('scheduleId');
  const adId = url.searchParams.get('adId'); // 'default' to force legacy default ad
  const forceUpdate = url.searchParams.get('adForceUpdate') === 'true';
  const design = url.searchParams.get('design') === 'fb' ? 'fb' : '';
  const mode = url.searchParams.get('mode');
  const partnerHint = url.searchParams.get('partner');
  const forcedPartnerId = url.searchParams.get('partnerId');

  // Validate lang parameter
  if (!['zh', 'en'].includes(lang)) {
    return new Response(JSON.stringify({ error: 'Invalid lang parameter. Must be zh or en.' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // CORS headers - allow development environments
  const allowedOrigins = [
    'http://localhost:4321',
    'http://localhost:8788',
    'http://dev.fatbobman.com:4321',
    'http://dev.fatbobman.com:8788',
    'https://fatbobman.com',
    'https://fatbobman.github.io',
    'blogsource-8wyy6rcw.edgeone.site',
  ];

  const origin = request.headers.get('Origin');
  const exposeHeaders =
    'X-Build-Number, X-Ad-Id, X-Sponsor-Id, X-Ad-Version, X-Ad-Lang, X-UTM-Campaign, X-Force-Update, Last-Modified';

  const headers = new Headers({
    'content-type': 'text/html; charset=UTF-8',
    'X-Build-Number': BUILD_NUMBER,
  });

  if (origin && allowedOrigins.includes(origin)) {
    headers.append('Access-Control-Allow-Origin', origin);
    headers.append('Vary', 'Origin');
    headers.append('Access-Control-Expose-Headers', exposeHeaders);
  }

  // Handle CORS preflight requests
  if (request.method === 'OPTIONS') {
    headers.append('Access-Control-Allow-Methods', 'GET, OPTIONS');
    headers.append('Access-Control-Allow-Headers', 'Accept, Content-Type');
    headers.append('Access-Control-Max-Age', '86400');
    return new Response(null, { status: 204, headers });
  }

  try {
    const kv = await getKV(env, false);

    // 合作方列表是独立的轻量请求，不需要读 adsSchedule
    if (mode === 'pool') {
      const rawPartners = await kv.get(PARTNERS_KEY, { type: 'text' });
      const partnersData = parsePartnersData(rawPartners);
      return poolResponse(headers, partnersData, lang);
    }

    const [rawAds, rawPartners] = await Promise.all([
      kv.get(ADS_KEY, { type: 'text' }),
      kv.get(PARTNERS_KEY, { type: 'text' }),
    ]);

    const adsData = rawAds ? safeParse(rawAds) : null;
    const partnersData = parsePartnersData(rawPartners);
    const lastUpdated = (adsData && adsData.metadata && adsData.metadata.lastUpdated) || new Date().toISOString();

    // ===== 1. 预览：强制指定合作方（忽略档期/状态，方便预览草稿） =====
    if (forcedPartnerId) {
      const partner = findPartner(partnersData, forcedPartnerId);
      const variant = partner && variantFor(partner, lang, requestedVersion);
      if (!variant) {
        return fallbackResponse(headers, lang);
      }
      return partnerResponse({
        partner,
        variant,
        partnersData,
        headers,
        request,
        lang,
        version: requestedVersion,
        design,
        forceUpdate,
      });
    }

    // ===== 2. 旧默认广告（强制预览） =====
    if (adId === 'default') {
      const defaultAd = getDefaultAd(adsData && adsData.default ? adsData.default[lang] : null, lang, requestedVersion);
      if (!defaultAd) {
        return fallbackResponse(headers, lang);
      }

      const html = renderAdByStyle(defaultAd, lang, defaultAd.style || 1, design);
      addMetadataHeaders(headers, {
        sponsorId: 'default',
        adId: `default-${lang}-v${requestedVersion}`,
        version: requestedVersion,
        lang,
        lastUpdated,
        forceUpdate,
      });
      headers.set('Cache-Control', 'public, max-age=300, stale-while-revalidate=600');
      return respondWithHtml(html, headers, request);
    }

    // ===== 3. 已售档期 =====
    let activeSchedule = null;

    if (adsData && Array.isArray(adsData.schedules)) {
      if (requestedScheduleId) {
        activeSchedule = adsData.schedules.find((s) => s.id === requestedScheduleId);
      } else if (requestedSponsorId) {
        activeSchedule = adsData.schedules.find((s) => s.sponsorId === requestedSponsorId && s.enabled);
      } else {
        const now = new Date();
        activeSchedule = adsData.schedules.find((s) => {
          if (!s.enabled) return false;
          const startDate = new Date(s.startDate + 'T00:00:00Z');
          const endDate = new Date(s.endDate + 'T23:59:59Z');
          return now >= startDate && now <= endDate;
        });
      }
    }

    if (activeSchedule) {
      const variants = (activeSchedule.variants && activeSchedule.variants[lang]) || [];
      const selectedVariant = findVariantWithFallback(variants, requestedVersion);

      if (selectedVariant) {
        const html = renderAdByStyle(selectedVariant, lang, selectedVariant.style || 1, design);

        addMetadataHeaders(headers, {
          sponsorId: activeSchedule.sponsorId,
          adId: `${activeSchedule.sponsorId}-${lang}-v${selectedVariant.version}`,
          version: selectedVariant.version,
          lang,
          lastUpdated,
          forceUpdate,
          campaign: activeSchedule.campaign,
        });

        // Cache for 30 seconds for sold sponsorship weeks
        headers.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=3600');
        return respondWithHtml(html, headers, request);
      }

      // 档期没有该语言/版本素材：回退旧默认广告（合作方池不接管已售档期）
      const defaultAd = getDefaultAd(adsData && adsData.default ? adsData.default[lang] : null, lang, requestedVersion);
      if (!defaultAd) {
        return fallbackResponse(headers, lang);
      }
      const html = renderAdByStyle(defaultAd, lang, defaultAd.style || 1, design);
      addMetadataHeaders(headers, {
        sponsorId: 'default',
        adId: `default-${lang}-v${requestedVersion}`,
        version: requestedVersion,
        lang,
        lastUpdated,
        forceUpdate,
      });
      headers.set('Cache-Control', 'public, max-age=300, stale-while-revalidate=600');
      return respondWithHtml(html, headers, request);
    }

    // ===== 4. 合作方池（无档期时） =====
    if (partnersData && partnersData.settings.enabled !== false) {
      const candidates = activePartners(partnersData, lang, requestedVersion);

      if (candidates.length === 0) {
        // 池已启用但当前没有可用合作方：留空，不显示自家推广
        return fallbackResponse(headers, lang);
      }

      // 优先选「卡片 + 内联都有素材」的合作方，避免同一页两处显示不同的人
      const dualSlot = candidates.filter(
        (item) => variantFor(item, lang, 1) !== null && variantFor(item, lang, 2) !== null
      );
      const pool = dualSlot.length > 0 ? dualSlot : candidates;

      // 显式指定（客户端已选）优先，即使它只提供了单个位置的素材
      let partner = partnerHint ? candidates.find((item) => item.id === partnerHint) || null : null;
      if (!partner) {
        partner = pickDeterministic(pool, {
          lang,
          rotationHours: partnersData.settings.rotationHours,
        });
      }

      const variant = partner ? variantFor(partner, lang, requestedVersion) : null;
      if (!variant) {
        return fallbackResponse(headers, lang);
      }

      return partnerResponse({
        partner,
        variant,
        partnersData,
        headers,
        request,
        lang,
        version: requestedVersion,
        design,
        forceUpdate,
      });
    }

    // ===== 5. 旧默认广告（合作方池尚未创建） =====
    const defaultAd = getDefaultAd(adsData && adsData.default ? adsData.default[lang] : null, lang, requestedVersion);
    if (!defaultAd) {
      return fallbackResponse(headers, lang);
    }

    const html = renderAdByStyle(defaultAd, lang, defaultAd.style || 1, design);
    addMetadataHeaders(headers, {
      sponsorId: 'default',
      adId: `default-${lang}-v${requestedVersion}`,
      version: requestedVersion,
      lang,
      lastUpdated,
      forceUpdate,
    });
    headers.set('Cache-Control', 'public, max-age=300, stale-while-revalidate=600');
    return respondWithHtml(html, headers, request);
  } catch (error) {
    console.error('Error fetching ad:', error);
    return fallbackResponse(headers, lang);
  }
}

function safeParse(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * 渲染合作方广告
 */
function partnerResponse({ partner, variant, partnersData, headers, request, lang, design, forceUpdate }) {
  const adData = withPartnerLabel(variant, partnersData.settings, lang);
  const html = renderAdByStyle(adData, lang, adData.style || 1, design);

  addMetadataHeaders(headers, {
    sponsorId: partner.id,
    adId: `${partner.id}-${lang}-v${variant.version}`,
    version: variant.version,
    lang,
    lastUpdated:
      partnersData.metadata && partnersData.metadata.lastUpdated
        ? partnersData.metadata.lastUpdated
        : new Date().toISOString(),
    forceUpdate,
  });

  // 合作方内容按 6 小时轮换，配合 2 小时 CDN 缓存
  headers.set('Cache-Control', 'public, max-age=7200, stale-while-revalidate=600');
  return respondWithHtml(html, headers, request);
}

/**
 * 公开的合作方池（客户端按 6 小时粘性选择时使用）
 */
function poolResponse(headers, partnersData, lang) {
  const body = partnersData
    ? publicPool(partnersData, lang)
    : { settings: null, partners: [], generatedAt: new Date().toISOString() };

  headers.set('content-type', 'application/json; charset=UTF-8');
  headers.set('Cache-Control', 'public, max-age=600, stale-while-revalidate=3600');
  return new Response(JSON.stringify(body), { status: 200, headers });
}

/**
 * 输出 HTML，带 ETag（SWR 客户端用 no-cache 请求，可省流量）
 */
async function respondWithHtml(html, headers, request) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(html));
  const etag = `"${btoa(String.fromCharCode(...new Uint8Array(hash)))}"`;

  if (request && request.headers.get('If-None-Match') === etag) {
    return new Response(null, { status: 304, headers });
  }

  headers.set('ETag', etag);
  return new Response(html, { headers });
}

/**
 * Find variant with fallback logic (适用于已售档期，保持原有行为)
 */
function findVariantWithFallback(variants, requestedVersion) {
  if (!variants || variants.length === 0) return null;

  let variant = variants.find((v) => v.version === requestedVersion);
  if (variant) return variant;

  if (requestedVersion !== 1) {
    variant = variants.find((v) => v.version === 1);
    if (variant) return variant;
  }

  return variants[0];
}

/**
 * Get default ad with dual-version support and backward compatibility
 */
function getDefaultAd(defaultData, lang, requestedVersion) {
  if (!defaultData) return null;
  if (Array.isArray(defaultData)) {
    return findVariantWithFallback(defaultData, requestedVersion);
  }
  return defaultData;
}

/**
 * Add metadata headers for SWR (Stale-While-Revalidate) support
 */
function addMetadataHeaders(headers, metadata) {
  headers.set('X-Ad-Id', metadata.adId);
  headers.set('X-Sponsor-Id', metadata.sponsorId);
  headers.set('X-Ad-Version', String(metadata.version));
  headers.set('X-Ad-Lang', metadata.lang);
  headers.set('Last-Modified', metadata.lastUpdated);

  if (metadata.campaign) {
    headers.set('X-UTM-Campaign', metadata.campaign);
  }
  if (metadata.forceUpdate) {
    headers.set('X-Force-Update', 'true');
  }
}

/**
 * Fallback response when no ad data available.
 *
 * 故意不返回 X-Sponsor-Id / X-Ad-Id，前端会据此清空广告位，
 * 避免把占位文案当成有效广告展示。
 */
function fallbackResponse(headers, lang) {
  const text = lang === 'zh' ? '广告位招租' : 'Ad space available';
  const html = `
<div class="relative my-12 not-prose font-sans">
  <div class="text-center py-8 text-gray-500 dark:text-gray-400">
    <p class="text-sm">${text}</p>
  </div>
</div>
  `.trim();

  headers.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=120');
  return new Response(html, { headers });
}
