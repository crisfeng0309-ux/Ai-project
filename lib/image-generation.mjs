import { postDeepSeek } from './ai.mjs';
import { marketLanguageName, isEnglishLanguage, scriptKindOf, buildHardNegativePrompt, HARD_NEGATIVE_PROMPT, PHYSICAL_PLAUSIBILITY } from './image-prompt-rules.mjs';
import { findCountry } from './knowledge/markets/index.mjs';
import { resolveTemplate, fitSlots, renderTemplate } from './image-recipes.mjs';

const defaultImageApiUrl = 'https://ark.cn-beijing.volces.com/api/v3/images/generations';
const defaultImageTaskApiUrl = 'https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks';
// 同步生图（Seedream 系列）实测常需 35–60 秒以上，自建服务器没有 Vercel 的 60 秒函数上限，
// 因此默认放宽到 150 秒，并允许用 ARK_IMAGE_TIMEOUT_MS 覆盖（上限 170 秒，需小于 Nginx proxy_read_timeout）。
const defaultImageTimeoutMs = 150000;

// 整个请求的总预算：必须明显小于前端 165 秒与 nginx 180 秒，
// 否则会出现「前端报超时、后端还在跑」——钱已经花了，用户却看到失败。
const totalBudgetMs = (() => {
  const configured = Number(process.env.IMAGE_TOTAL_BUDGET_MS || 150000);
  return Number.isFinite(configured) && configured > 0 ? Math.min(configured, 165000) : 150000;
})();
// 自检与商品翻译的预留时间
const checkReserveMs = 15000;
const factsReserveMs = 12000;
const minRetryMs = 40000;

// 生图这一步最多能用多久：给自检留出预留时间，且不低于 20 秒
export function imageCallBudget(remainingMs) {
  return Math.max(20000, Number(remainingMs || 0) - checkReserveMs);
}

// 重生成一次大约要 40 到 60 秒，剩余时间不够就不重试，直接把第一张图返回
export function retryAllowed(remainingMs) {
  return Number(remainingMs || 0) > minRetryMs;
}

export function totalBudget() {
  return totalBudgetMs;
}

// 平台名统一成英文：提示词里出现中文会被剥字，变成空串
function platformName(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const lower = raw.toLowerCase();
  if (lower.includes('tiktok') || raw.includes('抖音')) return 'TikTok Shop';
  if (lower.includes('shopee') || raw.includes('虾皮')) return 'Shopee';
  if (lower.includes('lazada') || raw.includes('来赞达')) return 'Lazada';
  if (lower.includes('amazon') || raw.includes('亚马逊')) return 'Amazon';
  if (lower.includes('temu')) return 'Temu';
  if (raw.includes('独立') || raw.includes('自有') || lower.includes('own site')) return '';
  return /[\u4e00-\u9fff]/.test(raw) ? '' : raw;
}

// CTA 是标准电商用语，不算编造；优先按国家取，其次按语言/书写系统兜底。
// 之前只认东南亚语言，日本/德国/韩国等市场取不到就一律退回 Buy now。
const MARKET_CTA = {
  美国: 'Shop now', 加拿大: 'Shop now', 澳大利亚: 'Shop now', 英国: 'Shop now', 新加坡: 'Buy now',
  墨西哥: 'Comprar ahora', 西班牙: 'Comprar ahora', 巴西: 'Comprar agora',
  德国: 'Jetzt kaufen', 法国: 'Acheter maintenant', 俄罗斯: 'Купить сейчас',
  沙特阿拉伯: 'اشترِ الآن', 阿联酋: 'اشترِ الآن',
  日本: '今すぐ購入', 韩国: '지금 구매하기',
  越南: 'Mua ngay', 泰国: 'ซื้อเลย', 印度尼西亚: 'Beli sekarang', 马来西亚: 'Beli sekarang'
};

function defaultCtaFor(market, language) {
  const byMarket = MARKET_CTA[String(market || '').trim()];
  if (byMarket) return byMarket;
  const kind = scriptKindOf(market);
  if (kind === 'ja') return '今すぐ購入';
  if (kind === 'ko') return '지금 구매하기';
  const lower = String(language || '').toLowerCase();
  if (lower.includes('thai')) return 'ซื้อเลย';
  if (lower.includes('vietnam')) return 'Mua ngay';
  if (lower.includes('indonesia') || lower.includes('malay')) return 'Beli sekarang';
  if (lower.includes('german')) return 'Jetzt kaufen';
  if (lower.includes('french')) return 'Acheter maintenant';
  if (lower.includes('spanish')) return 'Comprar ahora';
  if (lower.includes('portuguese')) return 'Comprar agora';
  if (lower.includes('russian')) return 'Купить сейчас';
  if (lower.includes('arabic')) return 'اشترِ الآن';
  return 'Shop now';
}

// 强调色只接受 #RRGGBB，其它一律丢弃，避免提示词里出现花哨颜色
function accentColor(value) {
  const raw = String(value || '').trim();
  return /^#[0-9a-f]{6}$/i.test(raw) ? raw.toUpperCase() : '';
}

function text(value, fallback = '') {
  if (typeof value === 'string') return value.trim();
  if (value === null || value === undefined) return fallback;
  return String(value);
}

function imageTimeoutMs() {
  const configured = Number(process.env.ARK_IMAGE_TIMEOUT_MS || process.env.DOUBAO_IMAGE_TIMEOUT_MS || defaultImageTimeoutMs);
  return Number.isFinite(configured) && configured > 0 ? Math.min(configured, 170000) : defaultImageTimeoutMs;
}

function taskTimeoutMs() {
  const configured = Number(process.env.ARK_IMAGE_TASK_TIMEOUT_MS || 15000);
  return Number.isFinite(configured) && configured > 0 ? Math.min(configured, 30000) : 15000;
}

function readImageUrl(body) {
  const candidates = [
    body?.data?.[0]?.url,
    body?.data?.[0]?.image_url,
    body?.data?.url,
    body?.data?.image_url,
    body?.images?.[0]?.url,
    body?.output?.images?.[0]?.url,
    body?.output?.[0]?.url,
    body?.output?.url,
    body?.output?.image_url,
    body?.result?.images?.[0]?.url,
    body?.result?.url,
    body?.result?.image_url,
    body?.url
  ];
  return candidates.find(value => typeof value === 'string' && value.trim()) || '';
}

function readBase64Image(body) {
  const candidates = [
    body?.data?.[0]?.b64_json,
    body?.data?.[0]?.base64,
    body?.data?.b64_json,
    body?.data?.base64,
    body?.images?.[0]?.b64_json,
    body?.images?.[0]?.base64,
    body?.result?.b64_json,
    body?.result?.base64
  ];
  const value = candidates.find(item => typeof item === 'string' && item.trim());
  return value ? `data:image/png;base64,${value}` : '';
}

function readTaskId(body) {
  return text(body?.id || body?.task_id || body?.taskId || body?.data?.id || body?.output?.task_id);
}

function readTaskStatus(body, imageUrl = '') {
  return text(body?.status || body?.state || body?.data?.status || body?.data?.state || body?.output?.status || (imageUrl ? 'succeeded' : 'running')).toLowerCase();
}

function readTaskError(body) {
  return text(body?.error?.message || body?.error || body?.message || body?.data?.error?.message || body?.data?.message, '豆包图片任务生成失败。');
}

function imageApiConfig() {
  return {
    apiKey: process.env.ARK_API_KEY || process.env.DOUBAO_API_KEY || '',
    model: process.env.ARK_IMAGE_MODEL || process.env.DOUBAO_IMAGE_MODEL || '',
    apiUrl: process.env.ARK_IMAGE_API_URL || process.env.DOUBAO_IMAGE_API_URL || defaultImageApiUrl
  };
}

function imageTaskApiUrl(apiUrl) {
  const configured = process.env.ARK_IMAGE_TASK_API_URL || process.env.DOUBAO_IMAGE_TASK_API_URL;
  if (configured) return configured;
  try { return `${new URL(apiUrl).origin}/api/v3/contents/generations/tasks`; } catch { return defaultImageTaskApiUrl; }
}

function imageTaskStatusUrl(taskId, apiUrl) {
  const configured = process.env.ARK_IMAGE_STATUS_API_URL || process.env.DOUBAO_IMAGE_STATUS_API_URL;
  if (configured) return configured.includes('{taskId}') ? configured.replace('{taskId}', encodeURIComponent(taskId)) : `${configured.replace(/\/$/, '')}/${encodeURIComponent(taskId)}`;
  return `${imageTaskApiUrl(apiUrl).replace(/\/$/, '')}/${encodeURIComponent(taskId)}`;
}

async function requestImageJson(url, options, timeoutMs) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const body = await response.json().catch(() => ({}));
    return { response, body };
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('IMAGE_API_TIMEOUT');
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

function assertImageConfig(config) {
  if (!config.apiKey) throw new Error('IMAGE_API_NOT_CONFIGURED');
  if (!config.model) throw new Error('IMAGE_MODEL_NOT_CONFIGURED');
}

// 用户看到的是中文，模型不该看到中文。
// productFactsEn 是同一份商品资料的英文版：素材生成时由 DeepSeek 一并写下并存在方案里；
// 老项目的方案没有这个字段，就在生图前现场翻一次（只翻商品事实，不翻文案），失败就退回「剥掉中文」的兜底。
async function translateProductFacts(input, budgetMs = factsReserveMs) {
  const product = input.product || {};
  const source = [
    text(product.name), text(product.category), text(product.specs),
    text(product.features), text(product.description),
    (Array.isArray(input.selectedSellingPoints) ? input.selectedSellingPoints : []).join('; ')
  ].filter(Boolean).join('\n');
  if (!source) return '';
  const response = await postDeepSeek({
    model: process.env.DEEPSEEK_MODEL || 'deepseek-chat',
    temperature: 0.1,
    max_tokens: 400,
    messages: [
      {
        role: 'system',
        content: 'You rewrite Chinese product notes into one compact English product brief that an image generation model can read. Output plain English prose only: 60 to 110 words, no markdown, no bullet points, no headings. Cover what the product is, its look and material, key specifications, confirmed functional selling points, and how its price should be handled (local currency only). Keep every fact exactly as given and never invent specs, claims or brands. Never output any Chinese character, pinyin, Japanese kana or Korean hangul.'
      },
      { role: 'user', content: source }
    ]
  }, Math.max(5000, budgetMs));
  const content = String(response?.choices?.[0]?.message?.content || '');
  return sanitizeForImageModel(content).replace(/\s+/g, ' ').trim().slice(0, 900);
}

export async function resolveProductFactsEn(input, budgetMs = factsReserveMs) {
  // 1. 方案里已经有英文事实（新生成的方案都带），直接用
  const given = cleanForImage(input.productFactsEn || input.scheme?.productFactsEn, 900);
  if (given.length >= 20) return given;
  // 2. 老方案没有，现场翻一次；翻译失败不能挡住生图
  try {
    return await translateProductFacts(input, budgetMs);
  } catch (error) {
    console.warn(`[adlab] 商品事实英译失败，退回剥字兜底：${error?.message || error}`);
    return '';
  }
}

// 用户最多能传 3 张商品图（正面/细节/包装），以前只送第一张，
// 第一张是包装盒时模型就完全看不到产品本体。这里把能用的都收进来。
const maxReferenceImages = (() => {
  const configured = Number(process.env.ARK_IMAGE_MAX_REFS || 3);
  return Number.isFinite(configured) && configured > 0 ? Math.min(configured, 4) : 3;
})();

// 商品 LOGO 单独取：它是品牌标识，不是商品照片。混进商品图会被模型当成「另一个角度」。
// 只有带 dataUrl 或 http(s) 地址时才有效，和参考图同样的合法来源判断。
export function logoReference(input = {}) {
  const url = String(input.product?.logo?.dataUrl || input.product?.logo?.url || input.logo || '').trim();
  if (!url) return '';
  if (!/^data:image\//i.test(url) && !/^https?:\/\//i.test(url)) return '';
  return url;
}

export function referenceImages(input = {}) {
  const list = [];
  const push = (value) => {
    const url = typeof value === 'string' ? value : value?.dataUrl || value?.url || '';
    const trimmed = String(url || '').trim();
    if (!trimmed || list.includes(trimmed)) return;
    if (!/^data:image\//i.test(trimmed) && !/^https?:\/\//i.test(trimmed)) return;
    list.push(trimmed);
  };
  if (Array.isArray(input.productImages)) input.productImages.forEach(push);
  push(input.productImage);
  return list.slice(0, maxReferenceImages);
}

// 英文市场要做一处替换：模板里写死了「不许英文广告文案」，但英文市场本来就该用英文
function adaptForEnglishMarket(templateText) {
  const replacement = 'English is the target-market language here, so the supplied English copy may be printed exactly as given; original product brand marks and standard currency symbols are also permitted.';
  return String(templateText || '')
    .replace(/Do not add English advertising copy\. The original product brand mark and standard currency symbols are permitted exceptions\./g, replacement)
    .replace(/Do not generate English advertising copy\. Original product brand marks and standard currency symbols are permitted exceptions\./g, replacement)
    .replace(/No English advertising copy is allowed\. Original product brand marks and standard currency symbols are permitted exceptions\./g, replacement);
}

export function buildImageGenerationPrompt(input, productFactsEn = '', options = {}) {
  const scheme = input.scheme || {};
  const product = input.product || {};
  const market = text(input.market);
  const language = marketLanguageName(market);
  // language 里带原生写法（日本語 / العربية），送模型前只保留语言代码那一段，
  // 免得被清洗后留下 "()" 这种空壳。
  const languageForPrompt = (() => {
    const raw = String(language || '');
    const code = findCountry(market)?.lang?.code || '';
    const label = String(findCountry(market)?.lang?.label || '').trim();
    // label 常是原生写法（日本語 / العربية），没有 ASCII 时用 Intl 取英文语言名
    const englishName = (() => {
      if (!code) return '';
      try { const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(code); return name && name !== code ? name : ''; } catch { return ''; }
    })();
    // 优先 Intl 的英文名，避免西语/葡语的变音符号被剥离；没有英文名时用原生写法
    if ((englishName || label) && code) return `${englishName || label} (${code})`;
    if (code) return `${code}`;
    return raw;
  })();
  const englishMarket = isEnglishLanguage(market);

  // 选模板 → 按槽位装文案 → 渲染
  const { key, template } = resolveTemplate(input);
  const copy = collectInImageCopy(scheme, market);
  // 无文字底图模式：所有文案槽位清空，renderTemplate 会把这些块整段删掉，
  // 于是模型只负责出画面，文字交给程序排版（验证「底图 + 程序排版」路线用）。
  const textMode = options.textMode || input.textMode || 'full';
  const platform = platformName(input.platform || scheme.platform);
  const cta = cleanForImage(scheme.ctaText, 24, market) || defaultCtaFor(market, language);   // cleanForImage 会丢掉疑似中文的 CTA
  const priceNote = cleanForImage(scheme.priceNote, 20, market);
  const accent = accentColor(scheme.accentColor);
  const sourceCopy = textMode === 'none' ? {} : { ...copy, callouts: copy.bullets, platform, cta, priceNote, accent };
  const { fitted, dropped } = fitSlots(template.slots, sourceCopy);
  if (dropped.length) console.warn(`[adlab] 模板 ${template.name} 放不下这些文案，已裁掉：${dropped.join('、')}`);

  // 英文商品事实：中文资料不进提示词，模型只读英文摘要
  const englishFacts = sanitizeForImageModel(text(productFactsEn), market).replace(/\s+/g, ' ').trim().slice(0, 900);
  const facts = englishFacts ? [englishFacts] : [
    fact('product', product.name, 60, market),
    fact('category', product.category, 40, market),
    fact('specs', product.specs || product.specifications, 80, market),
    fact('features', product.features, 160, market)
  ].filter(Boolean);

  const scene = cleanForImage(text(scheme.imagePrompt || input.prompt), 1600, market);
  const referenceCount = referenceImages(input).length;
  // 无文字模式下画面承诺"一个字都没有"，LOGO 里带字母，所以那种模式不带 LOGO
  const logo = textMode === 'none' ? '' : logoReference(input);

  // 模板说「依据 creative brief」，但简报是我们这边的数据，得显式给它
  const context = [
    'CONTEXT FROM THE CLIENT BRIEF — use it for the scene, mood and audience. Never print any of it on the canvas.',
    `Target-market language for every advertising string: ${languageForPrompt}.`,
    platform ? `Selling platform: ${platform}.` : '',
    scene ? `Scene to photograph: ${scene}` : '',
    facts.length ? `Product facts, reference only: ${facts.join('; ')}` : '',
    referenceCount > 1 ? `${referenceCount} reference photos show the SAME product from different angles — merge them into one consistent product, never different models.` : '',
    // LOGO 是最后一张参考图：只说「保持一致」模型会自己重画，所以要写清不许重绘、不许改字
    logo ? [
      'The LAST reference image is the product brand LOGO, not a product photo.',
      'Reproduce that mark exactly as given: same letterforms, same proportions, same colours, same spacing.',
      'Never redraw, restyle, translate, re-letter or add words to it, and never invent a similar-looking mark.',
      'Print it once, small and flat, as a real brand mark on the product or in a quiet corner of the layout, never competing with the product.',
      'If it cannot be reproduced faithfully at this size, leave that area clean instead of drawing an imitation.',
    ].join(' ') : '',
    PHYSICAL_PLAUSIBILITY,
    textMode === 'none' ? 'NO-TEXT MODE — produce the photograph and the layout zones only. Do not print any text anywhere: no headline, no labels, no price, no brand line, no fine print, no watermark. Keep the top, bottom and side zones visually quiet and slightly darkened exactly as described, so a text layer can be placed there later.' : ''
  ].filter(Boolean).join('\n');

  const body = renderTemplate(englishMarket ? adaptForEnglishMarket(template.prompt) : template.prompt, fitted);
  return sanitizeForImageModel(`${context}\n\n${body}`, market);
}

// 默认只留英文字段值，中文（简繁）、假名、韩文一律去掉。
// 这是最后一道闸：即使上游把中文写进了 imagePrompt，也不会传给生图模型。
//
// 但日本 / 韩国 / 中文市场本来就要求画面印当地文字：
// 如果这里无差别剥掉假名和谚文，文案会变成空串，图上就没有字了。
// 所以按书写系统决定剥哪些：kind = ja | ko | zh | other。
function sanitizeForImageModel(value, market = '') {
  const kind = scriptKindOf(market);
  let out = String(value || '').replace(/[\u3000-\u303f]/g, ' '); // 中文标点一律换空格
  if (kind !== 'ja' && kind !== 'zh') out = out.replace(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g, ''); // 汉字
  if (kind !== 'ja') out = out.replace(/[\u3040-\u30ff]/g, '');           // 日文假名
  if (kind !== 'ko') out = out.replace(/[\uac00-\ud7af\u1100-\u11ff]/g, ''); // 韩文
  return out
    .replace(/[（(]\s*[)）]/g, ' ')             // 去掉被剥空后留下的空括号
    .replace(/Target market:\s*\./g, 'Target market: as specified in the language line below.')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// 日文里混进简体中文是最容易看出来的错（日文用 設/備/連/無，中文写 设/备/连/无）。
// 提示词只能降低概率，这里再加一道兜底：命中简体专用字就直接丢掉这段文案，宁可少一行也不印错字。
const SIMPLIFIED_ONLY = /[设备连无线网络软显键轻随务从华产级质场适优价购买递结账车东汉语图应们这时间过还说对后]/;
function looksChinese(value, market) {
  if (scriptKindOf(market) !== 'ja') return false;
  const str = String(value || '');
  return SIMPLIFIED_ONLY.test(str);
}

function cleanForImage(value, max, market = '') {
  if (looksChinese(value, market)) {
    console.warn('[adlab] 日文方案里出现疑似中文文案，已丢弃：' + String(value).slice(0, 24));
    return '';
  }
  const cleaned = sanitizeForImageModel(text(value), market).replace(/\s+/g, ' ').trim();
  return cleaned.length > max ? `${cleaned.slice(0, max).trim()}…` : cleaned;
}

function fact(label, value, max, market = '') {
  const cleaned = cleanForImage(value, max, market);
  return cleaned ? `${label}: ${cleaned}` : '';
}

function collectInImageCopy(scheme, market = '') {
  const headline = cleanForImage(scheme.adTitle, 70, market);
  const subline = cleanForImage(scheme.adBody, 90, market);
  // 底部信息带用的四段极短文案：补上它们，画面才有参考图那种信息密度
  const statement = cleanForImage(scheme.bottomStatement, 90, market);
  const chips = (Array.isArray(scheme.sceneChips) ? scheme.sceneChips : [])
    .map(item => cleanForImage(item, 24, market))
    .filter(Boolean)
    .slice(0, 3);
  const finePrint = cleanForImage(scheme.finePrint, 80, market);
  const brandLine = cleanForImage(scheme.brandLine, 40, market);
  const bullets = (Array.isArray(scheme.sellingPointCopy) ? scheme.sellingPointCopy : [])
    .map(item => cleanForImage(item, 36, market))
    .filter(Boolean)
    .slice(0, 6);
  const price = cleanForImage(scheme.localPrice || scheme.priceText, 24, market);
  return { headline, subline, bullets, price, statement, chips, finePrint, brandLine };
}

// 合并负向词并去重：模板自己的 + 固定项，同一个词只保留第一次出现。
// 之前同一批词会在提示词正文、模板负向词、固定负向词里重复出现两三次，既费 token 也可能撞上游长度限制。
function mergedNegativePrompt(input, market = '') {
  const own = text(input.negativePrompt || input.scheme?.negativePrompt);
  // 按书写系统裁剪：日本市场不能一边要求印日文、一边把假名写进负向词
  const baseline = market ? buildHardNegativePrompt(market) : HARD_NEGATIVE_PROMPT;
  const seen = new Set();
  const merged = [];
  for (const raw of `${own},${baseline}`.split(',')) {
    const item = raw.trim();
    if (!item) continue;
    const key = item.toLowerCase().replace(/\s+/g, ' ').replace(/\.$/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged.join(', ');
}

const LANGUAGE_RETRY_HEAD = [
  'TEXT FAILURE RETRY — the previous render of this brief contained Chinese characters or garbled text, which is an absolute failure.',
  'This time print only the whitelist strings, exactly as supplied, in the target market language, and nothing else.',
  'Leave every other surface completely free of text: packaging, cartons, hang tags, care labels, price stickers, screens, signage, watermarks, clothing prints.',
  'If the reference photo carries Chinese anywhere, repaint that surface blank.',
  ''
].join('\n');

function buildLanguageRetryPrompt(prompt) {
  return `${LANGUAGE_RETRY_HEAD}\n${prompt}`;
}

// 提示词层面的约束总会有漏网的概率（尤其参考图上印着中文时）。
// 这里用视觉模型做一次生成后自检：只认「有中文」这一件事，答不出来就当通过，绝不阻塞出图。
// 日/韩市场要能识别「用中文冒充日文」这类错误：真日文一定混用假名，纯汉字或简体字都算错。
function scriptCheckIntro(market) {
  const kind = scriptKindOf(market);
  if (kind === 'ja') return 'This advertisement is for the JAPANESE market. Treat cjk as true when any printed copy is actually Chinese: simplified-Chinese-only characters (for example 轻 随 务 从 华 产 级 显 软 键) or text containing no Japanese kana (hiragana/katakana) at all. Real Japanese copy always mixes kanji with kana. ';
  if (kind === 'ko') return 'This advertisement is for the KOREAN market. Treat cjk as true when any printed copy uses Chinese characters or Japanese kana, or contains no Korean hangul at all. ';
  return '';
}

async function detectForeignScript(imageUrl, language, market, budgetMs = checkReserveMs) {
  const model = process.env.DEEPSEEK_VISION_MODEL || process.env.DEEPSEEK_MODEL || 'deepseek-chat';
  const response = await postDeepSeek({
    model,
    temperature: 0,
    max_tokens: 200,
    messages: [
      {
        role: 'system',
        content: scriptCheckIntro(market) + 'You are a strict advertising QA reviewer. Check two things about the printed text on this canvas. (1) cjk: any Chinese characters (simplified or traditional), pinyin, Japanese kana or Korean hangul — including packaging, tags, labels, screens, signs and watermarks. The brand mark printed on the product does not count. (2) gibberish: scrambled, mirrored, half-drawn or invented letters, or words that are not real words in the target language. Reply with JSON only: {"cjk": true|false, "gibberish": true|false, "where": "short note"}.'
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: `This advertisement must use only ${language}. Does the canvas contain any Chinese or other unwanted script?` },
          { type: 'image_url', image_url: { url: imageUrl } }
        ]
      }
    ]
  }, Math.max(5000, budgetMs));
  const raw = String(response?.choices?.[0]?.message?.content || '');
  // 视觉模型不保证严格 JSON：可能是空内容、带 ```json 包裹、或前后带解释。
  // 这里抓第一个 {...} 再解析，解析不出来就返回 skipped，并把 finish_reason 记进日志。
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) {
    console.warn(`[adlab] 语言自检没有拿到 JSON（finish_reason=${response?.choices?.[0]?.finish_reason || 'unknown'}，内容长度=${raw.length}）`);
    return { cjk: false, gibberish: false, skipped: true };
  }
  let parsed = {};
  try { parsed = JSON.parse(match[0]); } catch {
    console.warn(`[adlab] 语言自检 JSON 解析失败，按通过处理：${match[0].slice(0, 80)}`);
    return { cjk: false, gibberish: false, skipped: true };
  }
  return { cjk: parsed?.cjk === true, gibberish: parsed?.gibberish === true };
}

export async function generateDoubaoImage(input = {}) {
  const startedAt = Date.now();
  // 所有阶段共用这一个截止时间，任何一步都不能把总时长顶穿
  const deadline = startedAt + totalBudgetMs;
  const remaining = () => deadline - Date.now();
  const language = marketLanguageName(input.market);
  const { apiKey, model, apiUrl } = imageApiConfig();
  assertImageConfig({ apiKey, model });

  const productFactsEn = await resolveProductFactsEn(input, Math.min(factsReserveMs, Math.max(0, remaining())));
  const prompt = buildImageGenerationPrompt(input, productFactsEn, { textMode: input.textMode });

  const requestBody = {
    model,
    prompt,
    response_format: 'url',
    size: text(input.size, process.env.ARK_IMAGE_SIZE || '1024x1024'),
    watermark: false
  };
  const references = referenceImages(input);
  const logoImage = input.textMode === 'none' ? '' : logoReference(input);
  const allImages = logoImage ? [...references, logoImage] : references;
  if (allImages.length) requestBody.image = allImages;
  requestBody.negative_prompt = mergedNegativePrompt(input, input.market);

  const send = (budgetMs) => requestImageJson(apiUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(requestBody)
  }, Math.max(15000, Math.min(imageTimeoutMs(), budgetMs)));
  let { response, body } = await send(imageCallBudget(remaining()));
  // 有的部署只接受单张参考图：多图被 400 时退回第一张再试一次，不能因为多传图把生图弄坏
  // 比例对应的尺寸如果被上游拒绝，退回默认方形再试一次，不能因为选了个比例就出不了图
  if (!response.ok && response.status === 400 && requestBody.size && requestBody.size !== '1024x1024') {
    console.warn(`[adlab] 尺寸 ${requestBody.size} 被拒绝，退回 1024x1024 重试`);
    requestBody.size = '1024x1024';
    ({ response, body } = await send(imageCallBudget(remaining())));
  }
  if (!response.ok && response.status === 400 && Array.isArray(requestBody.image) && requestBody.image.length > 1) {
    console.warn('[adlab] 多张参考图被拒绝，退回第一张（商品图）重试');
    requestBody.image = [requestBody.image[0]];
    ({ response, body } = await send(imageCallBudget(remaining())));
  }
  if (!response.ok) {
    const detail = text(body?.error?.message || body?.message || body?.error, `HTTP ${response.status}`);
    throw new Error(`IMAGE_API_HTTP_${response.status}: ${detail}`);
  }
  let imageUrl = readImageUrl(body) || readBase64Image(body);
  const taskId = readTaskId(body);
  if (!imageUrl && !taskId) throw new Error('IMAGE_API_EMPTY_RESPONSE');

  // 生成后自检：检出中文就带更强的语言约束重生成一次。
  // 自检与重生成都要落在同一个总预算里：重生成一次约 40-60 秒，剩余时间不够就不重试。
  let languageCheck = 'skipped';
  if (imageUrl && /^https?:/i.test(imageUrl)) {
    try {
      const verdict = await detectForeignScript(imageUrl, language, input.market, Math.min(checkReserveMs, Math.max(5000, remaining())));
      const failed = verdict.cjk || verdict.gibberish;
      languageCheck = verdict.skipped ? 'skipped' : failed ? 'flagged' : 'ok';
      if (failed && retryAllowed(remaining() - 6000)) {
        console.warn(`[adlab] 生成结果自检未通过（中文=${verdict.cjk} 乱码=${verdict.gibberish}），加强约束后重新生成一次`);
        requestBody.prompt = buildLanguageRetryPrompt(prompt);
        const retry = await send(remaining() - 6000);
        if (retry.response.ok) {
          const retryUrl = readImageUrl(retry.body) || readBase64Image(retry.body);
          if (retryUrl) { imageUrl = retryUrl; languageCheck = 'retried'; }
        }
      }
    } catch (error) {
      console.warn(`[adlab] 生图语言自检未完成，按通过处理：${error?.message || error}`);
    }
  }

  return { imageUrl, taskId, provider: 'doubao', model, prompt, productFactsEn, languageCheck };
}

export async function startDoubaoImageTask(input = {}) {
  const config = imageApiConfig();
  assertImageConfig(config);
  const productFactsEn = await resolveProductFactsEn(input);
  const prompt = buildImageGenerationPrompt(input, productFactsEn, { textMode: input.textMode });
  if (!prompt) throw new Error('IMAGE_PROMPT_REQUIRED');
  const content = [{ type: 'text', text: prompt }, { type: 'text', text: `Negative prompt: ${mergedNegativePrompt(input, input.market)}` }];
  const logoImage = input.textMode === 'none' ? '' : logoReference(input);
  for (const url of (logoImage ? [...referenceImages(input), logoImage] : referenceImages(input))) content.push({ type: 'image_url', image_url: { url } });
  const requestBody = { model: config.model, content };
  const { response, body } = await requestImageJson(imageTaskApiUrl(config.apiUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
    body: JSON.stringify(requestBody)
  }, taskTimeoutMs());
  if (!response.ok) {
    const detail = text(body?.error?.message || body?.message || body?.error, `HTTP ${response.status}`);
    throw new Error(`IMAGE_API_HTTP_${response.status}: ${detail}`);
  }
  const imageUrl = readImageUrl(body) || readBase64Image(body);
  const taskId = readTaskId(body);
  if (!imageUrl && !taskId) throw new Error('IMAGE_API_EMPTY_RESPONSE');
  return { imageUrl, taskId, status: readTaskStatus(body, imageUrl), provider: 'doubao', model: config.model, productFactsEn };
}

export async function getDoubaoImageTaskStatus(taskId = '') {
  const config = imageApiConfig();
  assertImageConfig(config);
  const id = text(taskId);
  if (!id) throw new Error('IMAGE_TASK_ID_REQUIRED');
  const { response, body } = await requestImageJson(imageTaskStatusUrl(id, config.apiUrl), {
    method: 'GET',
    headers: { Authorization: `Bearer ${config.apiKey}` }
  }, taskTimeoutMs());
  if (!response.ok) {
    const detail = text(body?.error?.message || body?.message || body?.error, `HTTP ${response.status}`);
    throw new Error(`IMAGE_API_HTTP_${response.status}: ${detail}`);
  }
  const imageUrl = readImageUrl(body) || readBase64Image(body);
  const status = readTaskStatus(body, imageUrl);
  if (['failed', 'error', 'cancelled', 'canceled'].includes(status)) throw new Error(`IMAGE_TASK_FAILED: ${readTaskError(body)}`);
  return { taskId: id, status, imageUrl, provider: 'doubao', model: config.model };
}

export function imageGenerationErrorMessage(error) {
  const code = error?.message || '';
  if (code === 'IMAGE_API_NOT_CONFIGURED') return '请先配置豆包 API Key。';
  if (code === 'IMAGE_MODEL_NOT_CONFIGURED') return '请先配置豆包生图模型 Endpoint ID。';
  if (code === 'IMAGE_PROMPT_REQUIRED') return '当前模板没有可用的图片提示词。';
  if (code === 'IMAGE_API_EMPTY_RESPONSE') return '豆包接口没有返回图片地址或任务 ID。';
  if (code === 'IMAGE_TASK_ID_REQUIRED') return '缺少豆包图片任务 ID。';
  if (code.startsWith('IMAGE_TASK_FAILED:')) return `豆包图片任务失败：${code.slice('IMAGE_TASK_FAILED:'.length).trim()}`;
  if (code === 'IMAGE_API_TIMEOUT') return '豆包生图接口响应超时，请检查模型配置、API Key 和接口地址后重试。';
  return code.startsWith('IMAGE_API_HTTP_') ? `豆包生图接口调用失败：${code}` : '图片生成失败，请检查豆包接口配置。';
}
