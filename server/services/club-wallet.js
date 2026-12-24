// Cartão do clube na Carteira do celular: Apple Wallet (iPhone) e Google Wallet (Android). Ver docs/CLUBE.md.
//
// - É um complemento do app: mostra os pontos, o próximo vale e um QR code com o número do cartão (nunca o CPF).
// - Cada lado liga sozinho quando as variáveis dele estão preenchidas (`config.wallet`); senão, o app nem mostra o botão.
// - O número nasce quando a pessoa pede o cartão. `clubCards/<número>` guarda de quem é; o sócio guarda `cardCode`.
//   Quem não tem cartão não custa nenhuma leitura a mais.
// - Nada aqui derruba a venda nem o caixa: a atualização roda depois da resposta e, se falhar, fica só no log.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http2 from 'node:http2';
import path from 'node:path';
import forge from 'node-forge';
import sharp from 'sharp';
import { zipSync } from 'fflate';
import { config, ROOT } from '../config.js';
import { getStore, C } from '../store/index.js';
import { HttpError, badRequest, notFound, unauthorized } from '../http.js';
import { inBackground } from '../background.js';
import { serviceAccountToken } from '../integrations/google-auth.js';
import { cardInQr, cardNumber, formatCard, makeCardNumber } from '../../public/shared/club.js';
import { todayInSaoPaulo } from '../../public/shared/domain.js';
import { getClubRules } from './club.js';

const GREEN = '#07803d';
const STAMPS = 10;
const TICKET_MS = 10 * 60_000; // o endereço para baixar o cartão vale 10 minutos
const MAX_PHONES = 5;
const num = n => Number(n).toLocaleString('pt-BR');
const brl = cents => `R$ ${(cents / 100).toLocaleString('pt-BR', { minimumFractionDigits: cents % 100 ? 2 : 0 })}`;
const day = iso => iso.slice(5, 10).split('-').reverse().join('/');
const same = (a, b) => { const x = Buffer.from(String(a ?? '')), y = Buffer.from(String(b ?? '')); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// ---------------------------------------------------------------------------
// O que está ligado
// ---------------------------------------------------------------------------
let signerCache = null;
function appleSigner() {
  const { passTypeId, teamId, cert, key, wwdr } = config.wallet.apple;
  if (!config.wallet.baseUrl || !passTypeId || !teamId || !cert || !key || !wwdr) return null;
  if (signerCache?.cert !== cert || signerCache.key !== key) {
    signerCache = { cert, key };
    try {
      const signer = forge.pki.certificateFromPem(cert);
      const privateKey = forge.pki.privateKeyFromPem(key);
      if (signer.publicKey.n.compareTo(privateKey.n)) throw new Error('a chave não é a deste certificado');
      Object.assign(signerCache, { signer, privateKey, wwdr: forge.pki.certificateFromPem(wwdr), until: signer.validity.notAfter.getTime() });
    } catch (error) { console.error('[carteira] certificado da Apple:', error.message); }
  }
  return signerCache.until > Date.now() ? signerCache : null; // vencido: o botão some até renovar
}

let accountCache = null;
function googleAccount() {
  const { issuerId, credentials } = config.wallet.google;
  if (!config.wallet.baseUrl || !issuerId || !credentials) return null;
  if (accountCache?.from !== credentials) {
    accountCache = { from: credentials };
    try { accountCache.account = JSON.parse(credentials); } catch { console.error('[carteira] a conta de serviço do Google não é um JSON válido.'); }
  }
  return accountCache.account?.private_key ? accountCache.account : null;
}

export const walletReady = () => ({ apple: !!appleSigner(), google: !!googleAccount() });

// ---------------------------------------------------------------------------
// Número do cartão
// ---------------------------------------------------------------------------
async function cardOf(memberId) {
  for (let i = 0; i < 5; i++) {
    const number = makeCardNumber(String(crypto.randomInt(10_000_000)).padStart(7, '0'));
    const card = await getStore().transaction(async t => {
      const member = await t.get(C.clubMembers, memberId);
      if (!member) throw notFound('Cadastro do clube não encontrado.');
      const mine = member.cardCode ? await t.get(C.clubCards, member.cardCode) : null;
      if (mine) return mine;
      if (await t.get(C.clubCards, number)) return null; // já é de outra pessoa: sorteia de novo
      // A senha do cartão fica dentro dele e não pode mudar: é com ela que o iPhone pede a versão nova.
      const next = { memberId, token: crypto.randomBytes(24).toString('base64url'), createdAt: new Date().toISOString() };
      t.set(C.clubCards, number, next);
      t.set(C.clubMembers, memberId, { ...member, cardCode: number });
      return { ...next, id: number };
    });
    if (card) return card;
  }
  throw new Error('Não achou um número de cartão livre.');
}

export async function memberOfCard(number) {
  const card = await getStore().get(C.clubCards, number);
  return card?.memberId ? getStore().get(C.clubMembers, card.memberId) : null;
}

// ---------------------------------------------------------------------------
// O que o cartão diz
// ---------------------------------------------------------------------------
export function cardContent(member, rules) {
  const points = Math.max(0, member.points || 0), cashback = Math.max(0, member.cashback || 0), today = todayInSaoPaulo();
  const rewards = [...rules.rewards].sort((a, b) => a.cost - b.cost);
  const vouchers = (member.vouchers || []).filter(v => v.status === 'active' && v.expires >= today).sort((a, b) => b.value - a.value);
  const ready = rewards.filter(r => r.cost <= points).at(-1), next = rewards.find(r => r.cost > points);
  const names = member.name.trim().split(/\s+/);
  const back = [];
  if (vouchers.length) back.push(['Vales para usar', vouchers.map(v => `${brl(v.value)} em compras a partir de ${brl(v.minPurchase)}, até ${day(v.expires)}`).join('\n')]);
  if (cashback) back.push(['Cashback', `${brl(cashback)} para usar na loja`]);
  if (ready) back.push(['Troque no app', `Seus pontos já valem ${brl(ready.value)} de desconto.`]);
  if (next) back.push(['Próximo vale', `${brl(next.value)}: faltam ${num(next.cost - points)} pontos`]);
  back.push(['Como usar', 'Mostre este cartão ou diga seu CPF no caixa, antes de pagar. A compra vira pontos em alguns minutos.']);
  return {
    name: names.length > 1 ? `${names[0]} ${names.at(-1)}` : names[0], points, back,
    // O vale já trocado vem antes e leva a data: ela passa e ninguém precisa atualizar o cartão para não enganar.
    voucher: vouchers.length ? { label: 'Seu vale', text: `${brl(vouchers[0].value)} até ${day(vouchers[0].expires)}` }
      : ready ? { label: 'Seu vale', text: `${brl(ready.value)} pronto` }
        : next ? { label: 'Próximo vale', text: `Faltam ${num(next.cost - points)}` } : null,
    stamps: ready ? STAMPS : next ? Math.floor((points / next.cost) * STAMPS) : 0
  };
}

// Faixa com as 10 patinhas (desenho "Selos", escolhido em 24/12/2026). Sem texto: não depende de fonte no servidor.
const PAW = '<ellipse cx="-8.5" cy="-1.5" rx="2.9" ry="3.8"/><ellipse cx="-3.3" cy="-7.4" rx="3" ry="4"/><ellipse cx="3.3" cy="-7.4" rx="3" ry="4"/><ellipse cx="8.5" cy="-1.5" rx="2.9" ry="3.8"/><path d="M0-1.6c3.6 0 7 4 7 7.2 0 2.7-2 3.8-4 3.3-1.2-.3-1.9-.5-3-.5s-1.8.2-3 .5c-2 .5-4-.6-4-3.3C-7 2.4-3.6-1.6 0-1.6z"/>';
const stripCache = new Map();
export async function stripImage(stamps, width, height) {
  const key = `${stamps}:${width}`;
  if (!stripCache.has(key)) {
    const marks = Array.from({ length: STAMPS }, (_, i) => {
      const at = `translate(${43.5 + (i % 5) * 68} ${i < 5 ? 31 : 87})`;
      return i < stamps
        ? `<g transform="${at}"><circle r="23" fill="#f7c948"/><g fill="#05632f" transform="translate(0 1) scale(1.15)">${PAW}</g></g>`
        : `<g transform="${at}"><circle r="23" fill="#05632f"/><circle r="22" fill="none" stroke="#fff" stroke-opacity=".45" stroke-width="1.5" stroke-dasharray="3 4"/></g>`;
    }).join('');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 359 118"><rect x="-50" y="-50" width="500" height="250" fill="${GREEN}"/>${marks}</svg>`;
    stripCache.set(key, await sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toBuffer());
  }
  return stripCache.get(key);
}

// O Google busca a faixa por endereço. São só 11 desenhos e nenhum diz de quem é.
export async function stampsImage(count) {
  if (Number(count) > STAMPS) throw notFound('Imagem não encontrada.');
  return { __bytes: await stripImage(Number(count), 1032, 339), type: 'image/png', cache: 'public, max-age=86400' };
}

// ---------------------------------------------------------------------------
// Apple: o cartão é um arquivo assinado (.pkpass)
// ---------------------------------------------------------------------------
const ART = path.join(ROOT, 'server/assets/carteira');
let artCache = null;
const art = () => (artCache ??= Object.fromEntries(['logo', 'icon'].flatMap(n => ['', '@2x', '@3x'].map(x => [`${n}${x}.png`, fs.readFileSync(path.join(ART, `${n}${x}.png`))]))));

function passJson(card, member, rules) {
  const { passTypeId, teamId } = config.wallet.apple;
  const base = {
    formatVersion: 1, passTypeIdentifier: passTypeId, teamIdentifier: teamId, serialNumber: card.id,
    organizationName: 'Shopping Rural', description: 'Cartão do Clube Shopping Rural', logoText: 'Clube',
    backgroundColor: 'rgb(7,128,61)', foregroundColor: 'rgb(255,255,255)', labelColor: 'rgb(213,239,221)',
    webServiceURL: `${config.wallet.baseUrl}/api/carteira`, authenticationToken: card.token, sharingProhibited: true
  };
  // Conta apagada: o cartão que ficou no celular perde o nome, os pontos e o código.
  if (!member) return { ...base, voided: true, storeCard: { secondaryFields: [{ key: 'closed', label: 'CARTÃO ENCERRADO', value: 'Pode apagar este cartão' }] } };
  const content = cardContent(member, rules);
  return {
    ...base,
    storeCard: {
      headerFields: [{ key: 'points', label: 'PONTOS', value: num(content.points), changeMessage: 'Você agora tem %@ pontos' }],
      secondaryFields: [
        { key: 'name', label: 'SÓCIO', value: content.name },
        ...(content.voucher ? [{ key: 'voucher', label: content.voucher.label.toUpperCase(), value: content.voucher.text }] : [])
      ],
      backFields: [
        ...content.back.map(([label, value], i) => ({ key: `back${i}`, label, value })),
        { key: 'app', label: 'Ofertas e troca de pontos', value: config.wallet.appUrl }
      ]
    },
    barcodes: [{ format: 'PKBarcodeFormatQR', message: cardInQr(card.id), messageEncoding: 'iso-8859-1', altText: `Sócio ${formatCard(card.id)}` }],
    ...(config.wallet.storeLocation && { locations: [{ ...config.wallet.storeLocation, relevantText: 'Seu cartão do clube está aqui' }] })
  };
}

function signManifest(manifest, { signer, privateKey, wwdr }) {
  const { oids } = forge.pki;
  const p7 = forge.pkcs7.createSignedData();
  p7.content = forge.util.createBuffer(manifest, 'utf8');
  p7.addCertificate(wwdr);
  p7.addCertificate(signer);
  p7.addSigner({
    key: privateKey, certificate: signer, digestAlgorithm: oids.sha1, // o formato da Apple é SHA-1, no índice e na assinatura
    authenticatedAttributes: [{ type: oids.contentType, value: oids.data }, { type: oids.messageDigest }, { type: oids.signingTime, value: new Date() }]
  });
  p7.sign({ detached: true });
  return Buffer.from(forge.asn1.toDer(p7.toAsn1()).getBytes(), 'binary');
}

async function buildPass(card) {
  const apple = appleSigner();
  if (!apple) throw notFound('O cartão da Carteira ainda não está ligado.');
  const [member, rules] = await Promise.all([card.memberId ? getStore().get(C.clubMembers, card.memberId) : null, getClubRules()]);
  const stamps = member ? cardContent(member, rules).stamps : 0;
  const strips = await Promise.all([1, 2, 3].map(x => stripImage(stamps, 375 * x, 123 * x)));
  const files = { 'pass.json': Buffer.from(JSON.stringify(passJson(card, member, rules))), ...art(), 'strip.png': strips[0], 'strip@2x.png': strips[1], 'strip@3x.png': strips[2] };
  const manifest = JSON.stringify(Object.fromEntries(Object.entries(files).map(([name, data]) => [name, crypto.createHash('sha1').update(data).digest('hex')])));
  const bytes = Buffer.from(zipSync({ ...files, 'manifest.json': Buffer.from(manifest), signature: signManifest(manifest, apple) }));
  return { __bytes: bytes, type: 'application/vnd.apple.pkpass', cache: 'no-store' };
}

// O iPhone baixa o cartão por um endereço comum, sem a sessão do app. O bilhete no endereço vence em minutos.
const ticketMac = (card, until) => crypto.createHmac('sha256', card.token).update(`${card.id}.${until}`).digest('base64url');
const makeTicket = card => { const until = (Date.now() + TICKET_MS).toString(36); return `${until}.${ticketMac(card, until)}`; };

export async function downloadPass(number, ticket) {
  const card = cardNumber(number) ? await getStore().get(C.clubCards, number) : null;
  const [until, mac] = String(ticket).replace(/\.pkpass$/, '').split('.');
  if (!card?.memberId || !same(mac, ticketMac(card, until)) || !(parseInt(until, 36) > Date.now())) throw notFound('Este endereço venceu. Volte ao app e toque de novo em “Adicionar à Carteira”.');
  return buildPass(card);
}

// --- O que o iPhone chama sozinho (endereços e respostas definidos pela Apple) ---
const phoneId = (device, number) => crypto.createHash('sha256').update(`${device}:${number}`).digest('hex').slice(0, 40);
const phonesOf = number => getStore().list(C.clubWallets, { where: [['number', '==', number]] });

async function cardFromPhone(req, { type, number }) {
  const card = type === config.wallet.apple.passTypeId && cardNumber(number) ? await getStore().get(C.clubCards, number) : null;
  if (!card || !same(req.headers.authorization, `ApplePass ${card.token}`)) throw unauthorized('Cartão não reconhecido.');
  return card;
}

export async function registerPass(req, params, body) {
  const card = await cardFromPhone(req, params);
  const pushToken = String(body.pushToken || '');
  if (!/^[0-9a-f]{32,200}$/i.test(pushToken) || params.device.length > 200) throw badRequest('Aparelho não informado.');
  const id = phoneId(params.device, card.id);
  const known = await getStore().get(C.clubWallets, id);
  await getStore().set(C.clubWallets, id, { device: params.device, number: card.id, pushToken, updatedAt: new Date().toISOString() });
  if (!known) {
    const old = (await phonesOf(card.id)).filter(p => p.id !== id).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(MAX_PHONES - 1);
    for (const p of old) await getStore().remove(C.clubWallets, p.id);
  }
  return { __status: known ? 200 : 201 };
}

export async function unregisterPass(req, params) {
  const card = await cardFromPhone(req, params);
  await getStore().remove(C.clubWallets, phoneId(params.device, card.id));
  return { __status: 200 };
}

// Quais cartões deste aparelho mudaram depois da última conferência. A marca é a hora da última mudança do sócio.
export async function changedPasses({ device, type }, since) {
  const store = getStore();
  const phones = type === config.wallet.apple.passTypeId ? await store.list(C.clubWallets, { where: [['device', '==', device]], limit: 20 }) : [];
  const cards = (await Promise.all(phones.map(async ({ number }) => {
    const card = await store.get(C.clubCards, number);
    const at = card?.closedAt || (card && (await store.get(C.clubMembers, card.memberId))?.updatedAt);
    return at && { number, at: Date.parse(at) };
  }))).filter(Boolean);
  const changed = cards.filter(c => !(c.at <= Number(since || 0)));
  if (!changed.length) return { __status: 204 };
  return { serialNumbers: changed.map(c => c.number), lastUpdated: String(Math.max(...cards.map(c => c.at))) };
}

export async function latestPass(req, params) {
  return buildPass(await cardFromPhone(req, params));
}

// Toque vazio: o iPhone entende que o cartão mudou e vem buscar. Devolve os aparelhos que não existem mais.
function nudgePhones(phones) {
  const { cert, key, passTypeId, pushUrl } = config.wallet.apple;
  return new Promise(resolve => {
    const gone = [];
    let left = phones.length;
    const session = http2.connect(pushUrl, { cert, key });
    const end = () => { clearTimeout(timer); session.destroy(); resolve(gone); };
    const timer = setTimeout(() => { console.error('[carteira] a Apple não respondeu a tempo.'); end(); }, 10_000);
    session.on('error', error => { console.error('[carteira] aviso à Apple:', error.message); end(); });
    for (const phone of phones) {
      const stream = session.request({ ':method': 'POST', ':path': `/3/device/${phone.pushToken}`, 'apns-topic': passTypeId });
      let status = 0, text = '';
      stream.setEncoding('utf8');
      stream.on('response', headers => { status = headers[':status']; });
      stream.on('data', chunk => { text += chunk; });
      stream.on('error', () => {});
      stream.on('close', () => {
        if (status === 410 || /BadDeviceToken|Unregistered/.test(text)) gone.push(phone);
        else if (status !== 200) console.error('[carteira] a Apple recusou o aviso:', status, text.slice(0, 200));
        if (--left === 0) end();
      });
      stream.end('{}');
    }
  });
}

async function refreshApple(number) {
  if (!appleSigner()) return;
  const phones = await phonesOf(number);
  if (!phones.length) return;
  for (const phone of await nudgePhones(phones)) await getStore().remove(C.clubWallets, phone.id);
}

// ---------------------------------------------------------------------------
// Google: o cartão fica no Google e é mudado por lá
// ---------------------------------------------------------------------------
const GOOGLE_API = 'https://walletobjects.googleapis.com/walletobjects/v1';
const image = (uri, text) => ({ sourceUri: { uri }, contentDescription: { defaultValue: { language: 'pt-BR', value: text } } });
const googleId = name => `${config.wallet.google.issuerId}.${name}`;

async function google(method, route, body) {
  const token = await serviceAccountToken(googleAccount(), 'https://www.googleapis.com/auth/wallet_object.issuer');
  const response = await fetch(`${GOOGLE_API}/${route}`, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000)
  });
  if (response.ok) return true;
  if (response.status === 404 && method === 'PATCH') return false;
  throw new Error(`Google Wallet respondeu ${response.status}: ${(await response.text()).slice(0, 300)}`);
}
const save = async (kind, body) => { if (!(await google('PATCH', `${kind}/${body.id}`, body))) await google('POST', kind, body); };

// O modelo do cartão (nome, cor, logo) é um só. Confere uma vez a cada vez que o servidor liga.
let programReady = null;
function saveProgram() {
  programReady ??= save('loyaltyClass', {
    id: googleId('clube'), issuerName: 'Shopping Rural', programName: 'Clube', reviewStatus: 'UNDER_REVIEW', countryCode: 'BR', hexBackgroundColor: GREEN,
    programLogo: image(`${config.wallet.baseUrl}/assets/clube-carteira.png`, 'Shopping Rural'), multipleDevicesAndHoldersAllowedStatus: 'ONE_USER_ALL_DEVICES',
    ...(config.wallet.storeLocation && { merchantLocations: [config.wallet.storeLocation] })
  }).catch(error => { programReady = null; throw error; });
  return programReady;
}

function loyaltyObject(number, member, rules) {
  const id = googleId(number);
  if (!member) return { id, state: 'INACTIVE', accountName: 'Cartão encerrado', accountId: '-', loyaltyPoints: { label: 'Pontos', balance: { int: 0 } }, secondaryLoyaltyPoints: null, barcode: null, heroImage: null, textModulesData: [], linksModuleData: null };
  const content = cardContent(member, rules);
  return {
    id, classId: googleId('clube'), state: 'ACTIVE', accountName: content.name, accountId: number,
    loyaltyPoints: { label: 'Pontos', balance: { int: content.points } },
    secondaryLoyaltyPoints: content.voucher ? { label: content.voucher.label, balance: { string: content.voucher.text } } : null,
    barcode: { type: 'QR_CODE', value: cardInQr(number), alternateText: `Sócio ${formatCard(number)}` },
    heroImage: image(`${config.wallet.baseUrl}/api/club/wallet/selos-${content.stamps}.png`, `${content.stamps} de ${STAMPS} selos`),
    textModulesData: content.back.map(([header, body], i) => ({ id: `texto${i}`, header, body })),
    linksModuleData: { uris: [{ id: 'app', uri: config.wallet.appUrl, description: 'Ofertas e troca de pontos' }] }
  };
}

function googleLink(number) {
  const account = googleAccount();
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
    iss: account.client_email, aud: 'google', typ: 'savetowallet', iat: Math.floor(Date.now() / 1000), origins: [],
    payload: { loyaltyObjects: [{ id: googleId(number), classId: googleId('clube') }] }
  })}`;
  return `https://pay.google.com/gp/v/save/${unsigned}.${crypto.sign('RSA-SHA256', Buffer.from(unsigned), account.private_key).toString('base64url')}`;
}

// ---------------------------------------------------------------------------
// Para o app e para o resto do clube
// ---------------------------------------------------------------------------
// O app pede e recebe o endereço que abre a Carteira do celular.
export async function walletLink(member, input) {
  const kind = input.kind === 'apple' ? 'apple' : 'google';
  if (!walletReady()[kind]) throw notFound('O cartão da Carteira ainda não está disponível.');
  const card = await cardOf(member.id);
  if (kind === 'apple') return { url: `${config.wallet.baseUrl}/api/club/wallet/apple/${card.id}/${makeTicket(card)}.pkpass` };
  try {
    await saveProgram();
    await save('loyaltyObject', loyaltyObject(card.id, member, await getClubRules()));
  } catch (error) {
    console.error('[carteira] Android:', error.message);
    throw new HttpError(503, 'A Carteira do Google não respondeu agora. Tente de novo em alguns minutos.');
  }
  if (!card.google) await getStore().update(C.clubCards, card.id, { google: true });
  return { url: googleLink(card.id) };
}

// Chamado depois de toda mudança de saldo, já fora da transação. Não espera e nunca dá erro para quem chamou.
// O Google avisa a pessoa na tela só quando ela GANHA pontos (há limite de avisos por dia).
export function cardChanged(member, { gained = false } = {}) {
  const number = member?.cardCode;
  if (!number) return null;
  return inBackground('carteira', () => Promise.all([
    refreshApple(number).catch(error => console.error('[carteira] iPhone:', error.message)),
    refreshGoogle(number, gained).catch(error => console.error('[carteira] Android:', error.message))
  ]));
}

async function refreshGoogle(number, gained) {
  if (!googleAccount() || !(await getStore().get(C.clubCards, number))?.google) return;
  // Lê o sócio de novo: com duas vendas seguidas, vale o saldo mais novo.
  const member = await memberOfCard(number);
  if (member) await google('PATCH', `loyaltyObject/${googleId(number)}`, { ...loyaltyObject(number, member, await getClubRules()), ...(gained && { notifyPreference: 'NOTIFY_ON_UPDATE' }) });
}

// Conta apagada: o número fica sem dono e o cartão que está no celular perde o nome, os pontos e o código.
export async function closeCard(member) {
  const number = member.cardCode;
  if (!number) return;
  const card = await getStore().get(C.clubCards, number);
  if (!card) return;
  await getStore().update(C.clubCards, number, { memberId: '', closedAt: new Date().toISOString() });
  inBackground('carteira', () => Promise.all([
    refreshApple(number).catch(error => console.error('[carteira] iPhone:', error.message)),
    card.google && googleAccount() ? google('PATCH', `loyaltyObject/${googleId(number)}`, loyaltyObject(number, null)).catch(error => console.error('[carteira] Android:', error.message)) : null
  ]));
}
