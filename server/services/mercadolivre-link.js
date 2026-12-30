// Ligar e desligar a conta do Mercado Livre (Ajustes › Conexões). O dono da loja autoriza na página do próprio
// Mercado Livre; ele devolve a pessoa para /conexao-mercado-livre, e o portal (já com a pessoa identificada)
// troca o código pelos tokens. `state` garante que a volta é de um pedido feito aqui, há pouco tempo;
// `verifier` (PKCE) garante que só o portal consegue usar o código.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { getStore, C } from '../store/index.js';
import { audit } from '../audit.js';
import { badRequest, forbidden, clean } from '../http.js';
import { setIntegrationState } from './integrations.js';
import { mercadoLivreReady, authorizationUrl, openSession, clearSession, sellerCall, linkedSellerId } from '../integrations/mercadolivre.js';

const PENDING_DOC = 'mercadolivre-link';
const PENDING_MS = 30 * 60_000;

function requireTeam(user) {
  if (!['owner', 'manager', 'site'].includes(user.role)) throw forbidden('Quem liga o Mercado Livre é o dono, o gerente ou Vendas na internet.');
}

// Tem que ser igual, letra por letra, ao endereço cadastrado no App do Mercado Livre.
const callbackUrl = () => `${config.store.portalPublicUrl || `http://localhost:${config.port}`}/conexao-mercado-livre`;

export async function startLink(user) {
  requireTeam(user);
  if (!mercadoLivreReady()) throw badRequest('Falta colocar o código e a senha do App do Mercado Livre na Vercel. Veja “Como ligar”.');
  const state = crypto.randomBytes(24).toString('hex');
  const verifier = crypto.randomBytes(48).toString('base64url');
  await getStore().set(C.secrets, PENDING_DOC, { state, verifier, userId: user.id, at: Date.now() });
  return { url: authorizationUrl({ redirectUri: callbackUrl(), state, verifier }) };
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
  const code = clean.text(input.code, { required: true, max: 300, label: 'Código do Mercado Livre' });
  const session = await openSession({ code, redirectUri: callbackUrl(), verifier: pending.verifier });
  const me = await sellerCall('/users/me').catch(() => ({}));
  if (me?.site_id && me.site_id !== 'MLB') {
    await clearSession();
    throw badRequest('Essa conta não é do Mercado Livre do Brasil. Entre com a conta da loja.');
  }
  const shopName = me?.nickname || '';
  await setIntegrationState('mercadolivre', { status: 'connected', lastError: '', lastErrorAt: null, lastSyncAt: new Date().toISOString(), shopName, sellerId: session.userId });
  await setIntegrationState('agent', { waiting: true }); // com “Publicar sozinho” ligado, manda o que esperava esta conta
  await audit(user, { action: 'integrations.mercadolivre_link', entity: 'integrations', entityId: 'mercadolivre', summary: `Ligou a conta do Mercado Livre${shopName ? ` (${shopName})` : ''}` });
  return { shopName };
}

export async function unlink(user) {
  if (!['owner', 'manager'].includes(user.role)) throw forbidden('Só o dono ou o gerente desliga o Mercado Livre.');
  if (!(await linkedSellerId())) throw badRequest('O Mercado Livre já está desligado.');
  await clearSession();
  await setIntegrationState('mercadolivre', { status: 'not_connected', lastError: '', shopName: '' });
  await audit(user, { action: 'integrations.mercadolivre_unlink', entity: 'integrations', entityId: 'mercadolivre', summary: 'Desligou a conta do Mercado Livre' });
  return { ok: true };
}
