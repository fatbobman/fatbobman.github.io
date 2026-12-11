/**
 * Partner pool (默认位商务合作 / 联盟推广)
 *
 * 存储在 EdgeOne KV 的独立键 adsPartners 中，与 adsSchedule 互不影响：
 * - adsSchedule：售出的商务档期（按 UTC 日期排期）
 * - adsPartners：无档期时轮换的合作方池
 *
 * 分成条款（commission）、结算入口（payoutUrl）、联系人等属于内部信息，
 * 只允许管理员接口返回，公开接口（/ads?mode=pool）只暴露 id 与权重。
 */

export const PARTNERS_KEY = 'adsPartners';
export const PARTNER_STATUSES = ['active', 'paused', 'ended'];
export const PARTNER_DATA_VERSION = '3.0';

export const DEFAULT_PARTNER_SETTINGS = {
  enabled: true,
  rotationHours: 6,
  weighted: true,
  labels: {
    zh: '推荐 · Picks',
    en: 'Picks',
  },
};

export function emptyPartnersData() {
  return {
    settings: { ...DEFAULT_PARTNER_SETTINGS, labels: { ...DEFAULT_PARTNER_SETTINGS.labels } },
    partners: [],
    metadata: { lastUpdated: new Date().toISOString(), version: PARTNER_DATA_VERSION },
  };
}

function clampRotationHours(value) {
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours <= 0) return DEFAULT_PARTNER_SETTINGS.rotationHours;
  return Math.min(72, Math.max(1, Math.round(hours * 10) / 10));
}

export function normalizeSettings(input) {
  const source = input && typeof input === 'object' ? input : {};
  const labels = source.labels && typeof source.labels === 'object' ? source.labels : {};
  return {
    enabled: source.enabled !== false,
    rotationHours: clampRotationHours(source.rotationHours),
    weighted: source.weighted !== false,
    labels: {
      zh: typeof labels.zh === 'string' && labels.zh.trim() ? labels.zh.trim() : DEFAULT_PARTNER_SETTINGS.labels.zh,
      en: typeof labels.en === 'string' && labels.en.trim() ? labels.en.trim() : DEFAULT_PARTNER_SETTINGS.labels.en,
    },
  };
}

/**
 * 解析 KV 中的合作方数据。返回 null 表示尚未启用合作方池（回退到旧默认广告）。
 */
export function parsePartnersData(raw) {
  if (!raw) return null;
  let data;
  try {
    data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.partners)) return null;

  return {
    settings: normalizeSettings(data.settings),
    partners: data.partners.filter((item) => item && typeof item === 'object' && item.id),
    metadata: {
      lastUpdated: (data.metadata && data.metadata.lastUpdated) || new Date().toISOString(),
      version: (data.metadata && data.metadata.version) || PARTNER_DATA_VERSION,
    },
  };
}

function parseDateUtc(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isNaN(date.getTime()) ? null : date;
}

export function isWithinWindow(partner, now = Date.now()) {
  const start = partner.startDate ? parseDateUtc(partner.startDate) : null;
  const end = partner.endDate ? parseDateUtc(partner.endDate) : null;
  if (start && now < start.getTime()) return false;
  if (end && now > end.getTime() + 24 * 60 * 60 * 1000 - 1) return false;
  return true;
}

export function isPartnerActive(partner, now = Date.now()) {
  if (!partner || partner.status !== 'active') return false;
  const weight = Number(partner.weight);
  if (!Number.isFinite(weight) || weight <= 0) return false;
  return isWithinWindow(partner, now);
}

/**
 * 取指定语言的变体；版本严格匹配（v1 = 文末卡片，v2 = 文内），
 * 没有对应版本时跳过该合作方，避免用内联素材渲染卡片位。
 */
export function variantFor(partner, lang, version) {
  const variants = partner && partner.variants && Array.isArray(partner.variants[lang]) ? partner.variants[lang] : [];
  return variants.find((variant) => Number(variant.version) === Number(version)) || null;
}

export function activePartners(data, lang, version, now = Date.now()) {
  if (!data || !Array.isArray(data.partners)) return [];
  return data.partners.filter(
    (partner) => isPartnerActive(partner, now) && variantFor(partner, lang, version) !== null
  );
}

export function hash32(value) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

export function rotationBucket(now, rotationHours) {
  const windowMs = clampRotationHours(rotationHours) * 60 * 60 * 1000;
  return Math.floor(now / windowMs);
}

export function rotationWindowMs(rotationHours) {
  return clampRotationHours(rotationHours) * 60 * 60 * 1000;
}

/**
 * 无客户端参与时的兜底选择：同一时间窗、同一语言/位置的所有人看到同一条。
 * bucket 只用于打散，不保证每个访客固定。
 */
export function pickDeterministic(list, { lang, rotationHours, now = Date.now() }) {
  if (!list || list.length === 0) return null;
  const total = list.reduce((sum, partner) => sum + Math.max(1, Number(partner.weight) || 1), 0);
  // 不带 version：卡片位与内联位在同一时间窗必须落到同一个合作方
  let tick = hash32(rotationBucket(now, rotationHours) + '|' + lang) % total;
  for (const partner of list) {
    const weight = Math.max(1, Number(partner.weight) || 1);
    if (tick < weight) return partner;
    tick -= weight;
  }
  return list[list.length - 1];
}

export function findPartner(data, id) {
  if (!data || !id || !Array.isArray(data.partners)) return null;
  return data.partners.find((partner) => partner.id === id) || null;
}

export function labelFor(settings, lang) {
  const labels = (settings && settings.labels) || DEFAULT_PARTNER_SETTINGS.labels;
  return lang === 'zh' ? labels.zh : labels.en;
}

/**
 * 把合作方变体转换成渲染器认识的广告对象：
 * - 补上 label（顶部标签「推荐 · Picks」），覆盖默认的「赞助 · Sponsor」
 * - 兼容旧设计（badge 走 style 1/2 的旧渲染器）
 */
export function withPartnerLabel(variant, settings, lang) {
  const label = labelFor(settings, lang);
  return {
    ...variant,
    label: variant.label || label,
    badge: variant.badge || label,
  };
}

/**
 * 某个合作方在指定语言下支持哪些位置版本（1 = 卡片，2 = 内联）。
 * 客户端据此只挑「两个位置都有素材」的合作方，保证同一页两处一致。
 */
export function partnerVersions(partner, lang) {
  return [1, 2].filter((version) => variantFor(partner, lang, version) !== null);
}

export function activePartnersForLang(data, lang, now = Date.now()) {
  if (!data || !Array.isArray(data.partners)) return [];
  return data.partners.filter(
    (partner) => isPartnerActive(partner, now) && partnerVersions(partner, lang).length > 0
  );
}

/**
 * 公开池：只给 id、权重和可用版本，不泄露分成、联系方式等内部信息。
 */
export function publicPool(data, lang, now = Date.now()) {
  const enabled = !(data && data.settings && data.settings.enabled === false);
  const partners = (enabled ? activePartnersForLang(data, lang, now) : []).map((partner) => ({
    id: partner.id,
    weight: Math.max(1, Number(partner.weight) || 1),
    versions: partnerVersions(partner, lang),
  }));
  return {
    settings: {
      rotationHours: (data && data.settings && data.settings.rotationHours) || DEFAULT_PARTNER_SETTINGS.rotationHours,
      weighted: !(data && data.settings && data.settings.weighted === false),
      label: labelFor(data && data.settings, lang),
    },
    partners,
    generatedAt: new Date(now).toISOString(),
  };
}

function isValidLink(link) {
  if (typeof link !== 'string' || !link) return false;
  if (link.startsWith('#')) return true;
  try {
    const url = new URL(link);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function validatePartnerVariant(variant, prefix) {
  const errors = [];
  if (!variant || typeof variant !== 'object') {
    return [prefix + ' 不是有效的对象'];
  }
  if (!Number.isInteger(variant.version) || variant.version <= 0) {
    errors.push(prefix + ' version 必须是正整数');
  }
  if (variant.style !== undefined && ![1, 2].includes(variant.style)) {
    errors.push(prefix + ' style 必须是 1（卡片）或 2（内联）');
  }
  ['title', 'description', 'cta'].forEach((field) => {
    if (!variant[field]) errors.push(prefix + ' 缺少字段: ' + field);
  });
  if (!variant.link) {
    errors.push(prefix + ' 缺少字段: link');
  } else if (!isValidLink(variant.link)) {
    errors.push(prefix + ' link 必须是绝对 URL（建议用 l.fatbobman.com 短链）');
  }
  const style = variant.style === 2 ? 2 : 1;
  if (style === 1 && !variant.logo) {
    errors.push(prefix + ' style 1（卡片）需要 logo');
  }
  if (variant.features !== undefined && !Array.isArray(variant.features)) {
    errors.push(prefix + ' features 必须是数组');
  }
  return errors;
}

/**
 * 校验管理员提交的合作方数据。
 * @param {object} input - 合作方对象
 * @param {string[]} existingIds - 已存在的 id（编辑时传入其它合作方的 id）
 * @returns {{ valid: boolean, errors: string[], partner?: object }}
 */
export function validatePartner(input, existingIds = []) {
  const errors = [];
  if (!input || typeof input !== 'object') {
    return { valid: false, errors: ['合作方数据无效'] };
  }

  const id = typeof input.id === 'string' ? input.id.trim().toLowerCase() : '';
  if (!id) {
    errors.push('缺少字段: id');
  } else if (!/^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])?$/.test(id)) {
    errors.push('id 只能包含小写字母、数字和连字符，长度 2-40');
  } else if (existingIds.includes(id)) {
    errors.push('id 已存在: ' + id);
  }

  if (!input.name || typeof input.name !== 'string') {
    errors.push('缺少字段: name');
  }

  const status = input.status || 'active';
  if (!PARTNER_STATUSES.includes(status)) {
    errors.push('status 必须是 active / paused / ended');
  }

  const weight = input.weight === undefined ? 1 : Number(input.weight);
  if (!Number.isInteger(weight) || weight < 0 || weight > 100) {
    errors.push('weight 必须是 0-100 的整数');
  }

  const datePattern = /^\d{4}-\d{2}-\d{2}$/;
  if (input.startDate && !datePattern.test(input.startDate)) errors.push('startDate 格式应为 YYYY-MM-DD');
  if (input.endDate && !datePattern.test(input.endDate)) errors.push('endDate 格式应为 YYYY-MM-DD');
  if (input.startDate && input.endDate && input.startDate > input.endDate) {
    errors.push('startDate 不能晚于 endDate');
  }

  const variants = input.variants && typeof input.variants === 'object' ? input.variants : {};
  const zh = Array.isArray(variants.zh) ? variants.zh : [];
  const en = Array.isArray(variants.en) ? variants.en : [];
  if (zh.length === 0 && en.length === 0) {
    errors.push('至少需要一条中文或英文变体');
  }
  zh.forEach((variant, index) => errors.push(...validatePartnerVariant(variant, 'zh[' + index + '] ')));
  en.forEach((variant, index) => errors.push(...validatePartnerVariant(variant, 'en[' + index + '] ')));

  if (errors.length > 0) return { valid: false, errors };

  return {
    valid: true,
    errors: [],
    partner: {
      id,
      name: input.name.trim(),
      status,
      weight,
      startDate: input.startDate || '',
      endDate: input.endDate || '',
      commission: typeof input.commission === 'string' ? input.commission.trim() : '',
      payoutUrl: typeof input.payoutUrl === 'string' ? input.payoutUrl.trim() : '',
      contact: typeof input.contact === 'string' ? input.contact.trim() : '',
      notes: typeof input.notes === 'string' ? input.notes.trim() : '',
      variants: { zh, en },
      updatedAt: new Date().toISOString(),
    },
  };
}
