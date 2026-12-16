// Shopee Open Platform (API v2): assinatura, sessão da loja e chamadas. Só comunicação; as regras da
// loja ficam em server/services/shopee-*.js.
//
// - Guia oficial: https://open.shopee.com/developer-guide/20 (autorização e assinatura).
// - Assinatura: HMAC-SHA256 em hexadecimal, com a Partner Key, de
//     chamada pública: partner_id + caminho + timestamp
//     chamada da loja: partner_id + caminho + timestamp + access_token + shop_id
// - access_token vale 4 h; refresh_token, 30 dias; a autorização da loja, até 365 dias.
// - Os tokens ficam em `secrets/shopee` (coleção fechada nas regras do Firestore), cifrados com uma
//   chave tirada da Partner Key. Nunca vão para o navegador nem para o log.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { getStore, C } from '../store/index.js';

const RENEW_BEFORE_MS = 10 * 60_000;
const SESSION_DOC = 'shopee';

export const shopeeReady = () => !!(config.shopee.partnerId && config.shopee.partnerKey);
const apiBase = () => config.shopee.apiUrl
  || (config.shopee.sandbox ? 'https://openplatform.sandbox.test-stable.shopee.sg' : 'https://openplatform.shopee.com.br');
const authBase = () => config.shopee.authUrl
  || (config.shopee.sandbox ? 'https://open.sandbox.test-stable.shopee.com.br/auth' : 'https://open.shopee.com.br/auth');

// Erro que a Shopee devolveu (ou falta de resposta). `uncertain`: não dá para saber se ela fez ou não.
export class ShopeeError extends Error {
  constructor(message, { code = '', requestId = '', uncertain = false, offline = false } = {}) {
    super(message);
    this.status = 400; // a mensagem já está pronta para a pessoa ler (erros 500 são escondidos na nuvem)
    this.code = code;
    this.requestId = requestId;
    this.uncertain = uncertain;
    this.offline = offline;
  }
}

export function sign(path, timestamp, accessToken = '', shopId = '') {
  return crypto.createHmac('sha256', config.shopee.partnerKey)
    .update(`${config.shopee.partnerId}${path}${timestamp}${accessToken}${shopId}`).digest('hex');
}

// Link que o dono da loja abre para autorizar o portal.
export function authorizationUrl({ redirectUri, state }) {
  const url = new URL(authBase());
  url.search = new URLSearchParams({
    partner_id: String(config.shopee.partnerId), auth_type: 'seller', redirect_uri: redirectUri, response_type: 'code', state
  }).toString();
  return url.toString();
}

async function request(path, { method = 'GET', query = {}, body, form, session = null, timeoutMs = 25_000 } = {}) {
  if (!shopeeReady()) throw new ShopeeError('A Shopee ainda não está configurada no servidor.', { code: 'not_configured' });
  const timestamp = Math.floor(Date.now() / 1000);
  const url = new URL(path, apiBase());
  const params = {
    partner_id: config.shopee.partnerId, timestamp,
    ...(session ? { access_token: session.accessToken, shop_id: session.shopId } : {}),
    sign: sign(path, timestamp, session?.accessToken, session?.shopId),
    ...query
  };
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, Array.isArray(value) ? value.join(',') : String(value));
  }
  let response;
  let payload;
  try {
    response = await fetch(url, {
      method,
      headers: form ? {} : { 'Content-Type': 'application/json' },
      body: form || (body !== undefined ? JSON.stringify(body) : undefined),
      signal: AbortSignal.timeout(timeoutMs)
    });
    payload = await response.json();
  } catch {
    // Sem resposta legível: numa criação, a Shopee pode ter feito assim mesmo. A URL não vai no erro (tem token).
    throw new ShopeeError('A Shopee não respondeu agora. Tente de novo em alguns minutos.', { code: 'no_response', uncertain: method === 'POST', offline: true });
  }
  if (payload?.error) {
    throw new ShopeeError(`A Shopee não aceitou: ${payload.message || payload.error}`, { code: String(payload.error), requestId: payload.request_id });
  }
  if (!response.ok) {
    const offline = response.status >= 500;
    throw new ShopeeError(`A Shopee respondeu com o código ${response.status}. Tente de novo em alguns minutos.`, { code: `http_${response.status}`, uncertain: offline && method === 'POST', offline });
  }
  return payload;
}

// ---------------------------------------------------------------------------
// Sessão da loja
// ---------------------------------------------------------------------------
const vaultKey = () => crypto.createHash('sha256').update(`portal-shopping-rural:shopee:${config.shopee.partnerKey}`).digest();
function seal(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', vaultKey(), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map(b => b.toString('base64')).join('.');
}
function unseal(text) {
  try {
    const [iv, tag, data] = String(text).split('.').map(p => Buffer.from(p, 'base64'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', vaultKey(), iv);
    decipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8'));
  } catch {
    return null; // Partner Key trocada: precisa ligar a loja de novo
  }
}

const CHECK_MS = 60_000;
let cached = { at: 0, session: null };
let renewing = null;

async function readSession() {
  const doc = await getStore().get(C.secrets, SESSION_DOC);
  const session = doc?.sealed ? unseal(doc.sealed) : null;
  cached = { at: Date.now(), session };
  return session;
}
async function writeSession(session) {
  await getStore().set(C.secrets, SESSION_DOC, { sealed: seal(session), updatedAt: new Date().toISOString() });
  cached = { at: Date.now(), session };
  return session;
}
export async function clearSession() {
  await getStore().remove(C.secrets, SESSION_DOC);
  cached = { at: Date.now(), session: null };
}

// Loja ligada? Lido em toda tela de anúncios: guardado por 1 min para não gastar leitura do Firestore.
export async function linkedShopId() {
  if (!shopeeReady()) return null;
  if (Date.now() - cached.at > CHECK_MS) await readSession();
  return cached.session?.shopId || null;
}

const fromTokens = (payload, shopId) => ({
  shopId: Number(shopId), accessToken: payload.access_token, refreshToken: payload.refresh_token,
  expiresAt: Date.now() + (Number(payload.expire_in) || 4 * 3600) * 1000
});

// Troca o código da autorização (vale 10 min, uma vez só) pelos tokens da loja.
export async function openSession({ code, shopId, mainAccountId }) {
  const payload = await request('/api/v2/auth/token/get', {
    method: 'POST',
    body: { code, partner_id: config.shopee.partnerId, ...(shopId ? { shop_id: Number(shopId) } : { main_account_id: Number(mainAccountId) }) }
  });
  let shop = shopId;
  if (!shop) {
    const shops = payload.shop_id_list || [];
    if (shops.length !== 1) throw new ShopeeError('Essa conta tem mais de uma loja. Ligue de novo e marque só a loja que o portal deve cuidar.', { code: 'many_shops' });
    [shop] = shops;
  }
  return writeSession(fromTokens(payload, shop));
}

async function renew(current) {
  renewing ??= (async () => {
    try {
      const payload = await request('/api/v2/auth/access_token/get', {
        method: 'POST', body: { refresh_token: current.refreshToken, shop_id: current.shopId, partner_id: config.shopee.partnerId }
      });
      return await writeSession(fromTokens(payload, current.shopId));
    } catch (error) {
      // Outra função da Vercel pode ter renovado no mesmo instante: usa o que ela gravou.
      await new Promise(resolve => setTimeout(resolve, config.shopee.raceWaitMs));
      const latest = await readSession();
      if (latest && latest.accessToken !== current.accessToken) return latest;
      if (error.offline) throw error;
      throw new ShopeeError('A ligação com a Shopee venceu. Em Ajustes › Conexões, toque em “Ligar a loja” de novo.', { code: 'link_expired', requestId: error.requestId });
    } finally {
      renewing = null;
    }
  })();
  return renewing;
}

async function currentSession() {
  const session = cached.session && Date.now() - cached.at < CHECK_MS ? cached.session : await readSession();
  if (!session) throw new ShopeeError('A loja da Shopee ainda não está ligada ao portal.', { code: 'not_linked' });
  return session.expiresAt - Date.now() < RENEW_BEFORE_MS ? renew(session) : session;
}

// A Shopee escreve "invalid_acceess_token" (com erro de digitação) em parte das respostas.
const isTokenError = code => /^(error_auth|invalid_acc\w*_token)$/i.test(code);

// Chamada em nome da loja; devolve só o `response`.
export async function shopCall(path, options = {}) {
  const session = await currentSession();
  try {
    return (await request(path, { ...options, session })).response ?? {};
  } catch (error) {
    if (!isTokenError(error.code)) throw error;
    // Recusado antes de executar: é seguro repetir uma vez com o token novo.
    const fresh = await renew(session);
    return (await request(path, { ...options, session: fresh })).response ?? {};
  }
}

// Renova a sessão mesmo sem uso (o refresh_token vence com 30 dias parado). Chamado todo dia.
export async function keepSessionAlive() {
  const session = await readSession();
  if (session) await renew(session);
}

// Foto em JPG -> código da imagem na Shopee.
export async function uploadImage(jpeg) {
  const form = new FormData();
  form.append('image', new Blob([jpeg], { type: 'image/jpeg' }), 'foto.jpg');
  const { response = {} } = await request('/api/v2/media_space/upload_image', { method: 'POST', form, timeoutMs: 45_000 });
  const id = response.image_info?.image_id || response.image_info_list?.[0]?.image_info?.image_id;
  if (!id) throw new ShopeeError('A Shopee não aceitou uma das fotos.', { code: 'image' });
  return id;
}

export const resetShopeeCache = () => { cached = { at: 0, session: null }; renewing = null; }; // testes
