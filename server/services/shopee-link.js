// Ligar e desligar a loja da Shopee (Ajustes › Conexões). O dono da loja autoriza na página da
// própria Shopee; ela devolve a pessoa para /conexao-shopee, e o portal (já com a pessoa identificada)
// troca o código pelos tokens. `state` garante que a volta é de um pedido feito aqui, há pouco tempo.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { getStore, C } from '../store/index.js';
import { audit } from '../audit.js';
import { badRequest, forbidden, clean } from '../http.js';
import { setIntegrationState } from './integrations.js';
import { shopeeReady, authorizationUrl, openSession, clearSession, shopCall, linkedShopId } from '../integrations/shopee.js';

const PENDING_DOC = 'shopee-link';
const PENDING_MS = 30 * 60_000;

function requireTeam(user) {
  if (!['owner', 'manager', 'site'].includes(user.role)) throw forbidden('Quem liga a Shopee é o dono, o gerente ou Vendas na internet.');
}

const callbackUrl = () => `${config.store.portalPublicUrl || `http://localhost:${config.port}`}/conexao-shopee`;

export async function startLink(user) {
  requireTeam(user);
  if (!shopeeReady()) throw badRequest('Falta colocar o código e a chave do App da Shopee na Vercel. Veja “Como ligar”.');
  const state = crypto.randomBytes(24).toString('hex');
  await getStore().set(C.secrets, PENDING_DOC, { state, userId: user.id, at: Date.now() });
  return { url: authorizationUrl({ redirectUri: callbackUrl(), state }) };
}

export async function finishLink(user, input = {}) {
  requireTeam(user);
  const store = getStore();
  const pending = await store.get(C.secrets, PENDING_DOC);
  const state = String(input.state || '');
  const valid = pending && pending.userId === user.id && Date.now() - pending.at < PENDING_MS
    && /^[0-9a-f]{48}$/.test(state) && crypto.timingSafeEqual(Buffer.from(state), Buffer.from(pending.state));
  if (!valid) throw badRequest('Essa autorização não vale mais. Em Conexões, toque em “Ligar a loja” e faça de novo.');
  await store.remove(C.secrets, PENDING_DOC); // uma vez só
  const code = clean.text(input.code, { required: true, max: 300, label: 'Código da Shopee' });
  const digits = value => (/^\d{1,20}$/.test(String(value || '')) ? String(value) : '');
  const shopId = digits(input.shopId);
  const mainAccountId = digits(input.mainAccountId);
  if (!shopId && !mainAccountId) throw badRequest('A Shopee não disse qual é a loja. Tente ligar de novo.');
  const session = await openSession({ code, shopId, mainAccountId });
  const shopName = await shopCall('/api/v2/shop/get_profile').then(r => r.shop_name || '').catch(() => '');
  await setIntegrationState('shopee', { status: 'connected', lastError: '', lastErrorAt: null, lastSyncAt: new Date().toISOString(), shopName, shopId: session.shopId });
  await setIntegrationState('agent', { waiting: true }); // com “Publicar sozinho” ligado, manda o que esperava esta conta
  await audit(user, { action: 'integrations.shopee_link', entity: 'integrations', entityId: 'shopee', summary: `Ligou a loja da Shopee${shopName ? ` (${shopName})` : ''}` });
  return { shopName };
}

export async function unlink(user) {
  if (!['owner', 'manager'].includes(user.role)) throw forbidden('Só o dono ou o gerente desliga a Shopee.');
  if (!(await linkedShopId())) throw badRequest('A Shopee já está desligada.');
  await clearSession();
  await setIntegrationState('shopee', { status: 'not_connected', lastError: '', shopName: '' });
  await audit(user, { action: 'integrations.shopee_unlink', entity: 'integrations', entityId: 'shopee', summary: 'Desligou a loja da Shopee' });
  return { ok: true };
}
