// Mercado Livre: autorização, sessão da loja e chamadas. Só comunicação; as regras da loja ficam em
// server/services/mercadolivre-*.js. Documentação: https://developers.mercadolivre.com.br/pt_br
//
// - O dono autoriza na página do Mercado Livre (com PKCE: um segredo de uso único que só o portal sabe).
// - access_token vale 6 h; refresh_token, 6 meses, e cada um só serve UMA vez.
// - Os tokens ficam em `secrets/mercadolivre` (coleção fechada nas regras do Firestore), cifrados.
//   Nunca vão para o navegador nem para o log.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { getStore, C } from '../store/index.js';
import { seal, unseal } from '../vault.js';

const RENEW_BEFORE_MS = 10 * 60_000;
const SESSION_DOC = 'mercadolivre';

export const mercadoLivreReady = () => !!(config.mercadoLivre.clientId && config.mercadoLivre.clientSecret);

// Erro que o Mercado Livre devolveu (ou falta de resposta). `uncertain`: não dá para saber se ele fez ou não.
// `causes`: os motivos da recusa, [{ code, message }].
export class MercadoLivreError extends Error {
  constructor(message, { code = '', causes = [], uncertain = false, offline = false } = {}) {
    super(message);
    this.status = 400; // a mensagem já está pronta para a pessoa ler (erros 500 são escondidos na nuvem)
    this.code = code;
    this.causes = causes;
    this.uncertain = uncertain;
    this.offline = offline;
  }
}

// Link que o dono da loja abre para autorizar o portal.
export function authorizationUrl({ redirectUri, state, verifier }) {
  const url = new URL(config.mercadoLivre.authUrl);
  url.search = new URLSearchParams({
    response_type: 'code', client_id: config.mercadoLivre.clientId, redirect_uri: redirectUri, state,
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256'
  }).toString();
  return url.toString();
}

async function request(path, { method = 'GET', query = {}, body, form, token = '', headers = {}, timeoutMs = 25_000, retried = false } = {}) {
  if (!mercadoLivreReady()) throw new MercadoLivreError('O Mercado Livre ainda não está configurado no servidor.', { code: 'not_configured' });
  const url = new URL(config.mercadoLivre.apiUrl + path);
  for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  let response;
  let text;
  try {
    response = await fetch(url, {
      method,
      headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: form || (body !== undefined ? JSON.stringify(body) : undefined),
      signal: AbortSignal.timeout(timeoutMs)
    });
    text = await response.text();
  } catch {
    // Sem resposta: numa criação, ele pode ter feito assim mesmo.
    throw new MercadoLivreError('O Mercado Livre não respondeu agora. Tente de novo em alguns minutos.', { code: 'no_response', uncertain: method === 'POST', offline: true });
  }
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch { /* página de erro em HTML */ }
  if (response.ok) return payload;
  // Muitas chamadas juntas: recusado antes de executar, então é seguro repetir uma vez.
  if (response.status === 429) {
    if (!retried) {
      await new Promise(resolve => setTimeout(resolve, config.mercadoLivre.raceWaitMs + Math.random() * 500));
      return request(path, { method, query, body, form, token, headers, timeoutMs, retried: true });
    }
    throw new MercadoLivreError('O Mercado Livre pediu para ir mais devagar. O portal tenta de novo em alguns minutos.', { code: 'http_429', offline: true });
  }
  if (response.status >= 500) {
    throw new MercadoLivreError(`O Mercado Livre respondeu com o código ${response.status}. Tente de novo em alguns minutos.`, { code: `http_${response.status}`, uncertain: method === 'POST', offline: true });
  }
  const causes = (Array.isArray(payload?.cause) ? payload.cause : []).filter(c => c && c.type !== 'warning').map(c => ({ code: String(c.code || ''), message: String(c.message || '') }));
  const reason = causes.map(c => c.message).filter(Boolean).join('; ') || payload?.message || payload?.error_description || payload?.error || `código ${response.status}`;
  throw new MercadoLivreError(`O Mercado Livre não aceitou: ${reason}`, { code: response.status === 401 && token ? 'http_401' : response.status === 404 ? 'http_404' : String(payload?.error || `http_${response.status}`), causes });
}

// ---------------------------------------------------------------------------
// Sessão da loja
// ---------------------------------------------------------------------------
const vaultSecret = () => `portal-shopping-rural:mercadolivre:${config.mercadoLivre.clientSecret}`;
const CHECK_MS = 60_000;
let cached = { at: 0, session: null };
let renewing = null;

async function readSession() {
  const doc = await getStore().get(C.secrets, SESSION_DOC);
  const session = doc?.sealed ? unseal(vaultSecret(), doc.sealed) : null;
  cached = { at: Date.now(), session };
  return session;
}
async function writeSession(session) {
  await getStore().set(C.secrets, SESSION_DOC, { sealed: seal(vaultSecret(), session), updatedAt: new Date().toISOString() });
  cached = { at: Date.now(), session };
  return session;
}
export async function clearSession() {
  await getStore().remove(C.secrets, SESSION_DOC);
  cached = { at: Date.now(), session: null };
}

// Conta ligada? Lido em toda tela de anúncios: guardado por 1 min para não gastar leitura do Firestore.
export async function linkedSellerId() {
  if (!mercadoLivreReady()) return null;
  if (Date.now() - cached.at > CHECK_MS) await readSession();
  return cached.session?.userId || null;
}

async function askTokens(params) {
  const payload = await request('/oauth/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    form: new URLSearchParams({ client_id: config.mercadoLivre.clientId, client_secret: config.mercadoLivre.clientSecret, ...params }).toString()
  });
  if (!payload?.access_token || !payload.refresh_token) throw new MercadoLivreError('O Mercado Livre não devolveu a autorização completa. Tente ligar de novo.', { code: 'no_token' });
  return {
    userId: Number(payload.user_id), accessToken: payload.access_token, refreshToken: payload.refresh_token,
    expiresAt: Date.now() + (Number(payload.expires_in) || 6 * 3600) * 1000
  };
}

// Troca o código da autorização (vale 10 min, uma vez só) pelos tokens da loja.
export async function openSession({ code, redirectUri, verifier }) {
  try {
    return await writeSession(await askTokens({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier }));
  } catch (error) {
    if (error.offline || error.code === 'no_token') throw error;
    if (error.code === 'invalid_client') throw new MercadoLivreError('O código ou a senha do App estão errados na Vercel. Confira MERCADOLIVRE_CLIENT_ID e MERCADOLIVRE_CLIENT_SECRET.', { code: error.code });
    if (error.code === 'invalid_operator_user_id') throw new MercadoLivreError('Entre no Mercado Livre com a conta principal da loja. A de colaborador não pode autorizar.', { code: error.code });
    throw new MercadoLivreError('O Mercado Livre não confirmou a autorização. Toque em “Ligar a loja” e faça de novo.', { code: error.code });
  }
}

async function renew(current) {
  renewing ??= (async () => {
    try {
      return await writeSession(await askTokens({ grant_type: 'refresh_token', refresh_token: current.refreshToken }));
    } catch (error) {
      // Outra função da Vercel pode ter renovado no mesmo instante: usa o que ela gravou.
      await new Promise(resolve => setTimeout(resolve, config.mercadoLivre.raceWaitMs));
      const latest = await readSession();
      if (latest && latest.accessToken !== current.accessToken) return latest;
      if (error.offline) throw error;
      throw new MercadoLivreError('A ligação com o Mercado Livre venceu. Em Ajustes › Conexões, toque em “Ligar a loja” de novo.', { code: 'link_expired' });
    } finally {
      renewing = null;
    }
  })();
  return renewing;
}

async function currentSession() {
  const session = cached.session && Date.now() - cached.at < CHECK_MS ? cached.session : await readSession();
  if (!session) throw new MercadoLivreError('A conta do Mercado Livre ainda não está ligada ao portal.', { code: 'not_linked' });
  return session.expiresAt - Date.now() < RENEW_BEFORE_MS ? renew(session) : session;
}

// Chamada em nome da loja. `path` pode ser uma função que recebe o número da conta.
export async function sellerCall(path, options = {}) {
  const session = await currentSession();
  const at = s => (typeof path === 'function' ? path(s.userId) : path);
  try {
    return await request(at(session), { ...options, token: session.accessToken });
  } catch (error) {
    if (error.code !== 'http_401') throw error;
    // Recusado antes de executar: é seguro repetir uma vez com o token novo.
    const fresh = await renew(session);
    return request(at(fresh), { ...options, token: fresh.accessToken });
  }
}

// Foto em JPG -> código da imagem no Mercado Livre.
export async function uploadPicture(jpeg) {
  const form = new FormData();
  form.append('file', new Blob([jpeg], { type: 'image/jpeg' }), 'foto.jpg');
  const picture = await sellerCall('/pictures/items/upload', { method: 'POST', form, timeoutMs: 45_000 });
  if (!picture?.id) throw new MercadoLivreError('O Mercado Livre não aceitou uma das fotos.', { code: 'image' });
  return picture.id;
}

export const resetMercadoLivreCache = () => { cached = { at: 0, session: null }; renewing = null; }; // testes
