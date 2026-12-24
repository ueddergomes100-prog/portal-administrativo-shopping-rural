// Cartão do clube na Carteira do celular, com certificado de teste e uma Apple e um Google de mentira.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import os from 'node:os';
import path from 'node:path';
import forge from 'node-forge';
import sharp from 'sharp';
import { unzipSync, strFromU8 } from 'fflate';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-carteira-'));
process.env.DATA_BACKEND = 'local';
process.env.DATA_DIR = dir;
process.env.UNIPLUS_API_URL = '';

const { getStore, C } = await import('../server/store/index.js');
const { config } = await import('../server/config.js');
const club = await import('../server/services/club.js');
const wallet = await import('../server/services/club-wallet.js');
const { handleApi } = await import('../server/router.js');
const { DEFAULT_CLUB, cardNumber, makeCardNumber } = await import('../public/shared/club.js');

const owner = { id: 'dono', name: 'Dono', role: 'owner' };
const CPF = '529.982.247-25';
const rules = { ...DEFAULT_CLUB, enabled: true, offers: [] };
const sale = (id, total, extra = {}) => ({ id, at: new Date(Date.now() + 1000).toISOString(), cpf: CPF, status: 'finalizada', total, items: [], ...extra });
const member = async () => (await getStore().list(C.clubMembers))[0];
const until = async (check, what) => { for (let i = 0; i < 100; i++) { if (await check()) return; await new Promise(r => setTimeout(r, 20)); } assert.fail(`não aconteceu: ${what}`); };

function certificate(name, days = 365) {
  const keys = forge.pki.rsa.generateKeyPair(2048), cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 86400_000 * 400);
  cert.validity.notAfter = new Date(Date.now() + 86400_000 * days);
  const attrs = [{ name: 'commonName', value: name }];
  cert.setSubject(attrs); cert.setIssuer(attrs); cert.sign(keys.privateKey, forge.md.sha256.create());
  return { cert: forge.pki.certificateToPem(cert), key: forge.pki.privateKeyToPem(keys.privateKey) };
}

// Servidor do portal de verdade, para testar as rotas como o iPhone chama.
const server = http.createServer((req, res) => { const url = new URL(req.url, 'http://x'); handleApi(req, res, url.pathname, url.searchParams); });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const call = (route, { method = 'GET', body, auth } = {}) => fetch(base + route, { method, headers: { 'Content-Type': 'application/json', ...(auth && { Authorization: auth }) }, body: body && JSON.stringify(body) });

// Apple de mentira: guarda os toques recebidos.
const touches = [];
let appleSays = 200;
const apns = http2.createServer();
apns.on('stream', (stream, headers) => { touches.push([headers[':path'], headers['apns-topic']]); stream.respond({ ':status': appleSays }); stream.end(appleSays === 200 ? '' : '{"reason":"Unregistered"}'); });
await new Promise(r => apns.listen(0, '127.0.0.1', r));

// Google de mentira.
const realFetch = globalThis.fetch, google = { docs: new Map(), calls: [] };
globalThis.fetch = async (url, options = {}) => {
  const text = String(url), json = (status, body) => new Response(JSON.stringify(body), { status });
  if (text.startsWith('https://oauth2.googleapis.com/')) return json(200, { access_token: 'ficha', expires_in: 3600 });
  if (!text.startsWith('https://walletobjects.googleapis.com/walletobjects/v1/')) return realFetch(url, options);
  const [kind, id] = text.split('/v1/')[1].split('/'), body = JSON.parse(options.body);
  google.calls.push({ method: options.method, kind, body });
  if (options.method === 'PATCH' && !google.docs.has(id)) return json(404, {});
  google.docs.set(body.id, { ...google.docs.get(body.id), ...body });
  return json(200, body);
};

let session, number, pass;
const PHONE = 'aparelho1', PUSH = 'ab'.repeat(32), TYPE = 'pass.com.shoppingrural.clube';

test('número do cartão: 8 algarismos, com ou sem "SR", e um errado não passa', () => {
  const n = makeCardNumber('0048219');
  assert.equal(n.length, 8);
  for (const ok of [n, `SR${n}`, `sr ${n.slice(0, 4)} ${n.slice(4)}`]) assert.equal(cardNumber(ok), n);
  const wrong = n.slice(0, 7) + (Number(n[7]) + 1) % 10;
  for (const bad of [wrong, CPF, '52998224725', '', `XX${n}`]) assert.equal(cardNumber(bad), '', bad);
});

test('sem as contas da Apple e do Google, nada aparece e nada quebra', async () => {
  await club.updateClubRules(owner, rules);
  session = await club.signup({ cpf: CPF, name: 'Maria Aparecida de Souza', phone: '34999990000', password: 'rural2026', accept: true });
  assert.deepEqual((await club.clubConfig()).wallet, { apple: false, google: false });
  await assert.rejects(async () => wallet.walletLink(await member(), { kind: 'apple' }), e => e.status === 404);
  await club.receiveSales({ sales: [sale('v1', 850)] });
  assert.equal((await member()).points, 850);
  assert.equal((await getStore().list(C.clubCards)).length, 0);
});

test('certificado vencido ou com a chave trocada: o botão continua escondido', async () => {
  const good = certificate('Passe de teste'), old = certificate('Vencido', -10);
  config.wallet.baseUrl = base;
  Object.assign(config.wallet.apple, { passTypeId: TYPE, teamId: 'EQUIPE1234', wwdr: certificate('Apple de teste').cert, pushUrl: `http://127.0.0.1:${apns.address().port}` });
  const errors = console.error; console.error = () => {};
  for (const bad of [{ cert: old.cert, key: old.key }, { cert: good.cert, key: old.key }, { cert: 'xx', key: 'yy' }]) {
    Object.assign(config.wallet.apple, bad);
    assert.equal(wallet.walletReady().apple, false);
  }
  console.error = errors;
  Object.assign(config.wallet.apple, good);
  assert.equal(wallet.walletReady().apple, true);
});

test('iPhone: baixa o cartão assinado, sem CPF, com nome, pontos e selos', async () => {
  const [first, second] = await Promise.all([1, 2].map(() => call('/api/club/me/wallet', { method: 'POST', body: { kind: 'apple' }, auth: `Bearer ${session.token}` }).then(r => r.json())));
  assert.equal((await getStore().list(C.clubCards)).length, 1, 'dois toques, um cartão só');
  number = (await member()).cardCode;
  assert.ok(first.url.includes(`/${number}/`) && second.url.includes(`/${number}/`));
  const response = await realFetch(first.url);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/vnd.apple.pkpass');
  const files = unzipSync(new Uint8Array(await response.arrayBuffer()));
  const manifest = JSON.parse(strFromU8(files['manifest.json']));
  assert.deepEqual(Object.keys(manifest).sort(), Object.keys(files).filter(f => !['manifest.json', 'signature'].includes(f)).sort());
  for (const [name, hash] of Object.entries(manifest)) assert.equal(crypto.createHash('sha1').update(files[name]).digest('hex'), hash, name);
  for (const [name, w, h] of [['strip.png', 375, 123], ['strip@3x.png', 1125, 369], ['icon@2x.png', 58, 58]]) { const m = await sharp(files[name]).metadata(); assert.deepEqual([m.width, m.height], [w, h], name); }
  pass = JSON.parse(strFromU8(files['pass.json']));
  const text = strFromU8(files['pass.json']);
  assert.ok(!text.includes('52998224725') && !text.includes(CPF) && !text.includes('99999'), 'sem CPF nem celular');
  assert.equal(pass.storeCard.headerFields[0].value, '850');
  assert.deepEqual(pass.storeCard.secondaryFields.map(f => f.value), ['Maria Souza', 'Faltam 150']);
  assert.equal(pass.barcodes[0].message, `SR${number}`);
  fs.writeFileSync(path.join(dir, 'manifest.json'), files['manifest.json']);
  fs.writeFileSync(path.join(dir, 'signature'), files.signature);
  // A assinatura confere com o índice (a conta é refeita aqui, por fora da biblioteca que assinou).
  const p7 = forge.pkcs7.messageFromAsn1(forge.asn1.fromDer(forge.util.createBuffer(Buffer.from(files.signature).toString('binary'))));
  const attrs = p7.rawCapture.authenticatedAttributes, set = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, attrs);
  const signed = Buffer.from(forge.asn1.toDer(set).getBytes(), 'binary');
  assert.ok(crypto.verify('sha1', signed, config.wallet.apple.cert, Buffer.from(p7.rawCapture.signature, 'binary')));
  assert.ok(signed.includes(crypto.createHash('sha1').update(files['manifest.json']).digest()), 'o resumo do índice está dentro do que foi assinado');
  assert.equal(p7.certificates.length, 2);
});

test('o endereço do cartão não serve com o bilhete errado nem vencido', async () => {
  const { url } = await wallet.walletLink(await member(), { kind: 'apple' });
  assert.equal((await realFetch(url.replace(/.{5}\.pkpass$/, 'AAAAA.pkpass'))).status, 404);
  const now = Date.now;
  Date.now = () => now() + 11 * 60_000;
  const late = await wallet.downloadPass(number, url.split('/').pop()).catch(e => e);
  Date.now = now;
  assert.equal(late.status, 404);
});

test('iPhone: só se registra com a senha do cartão, e a compra manda buscar a versão nova', async () => {
  const route = `/api/carteira/v1/devices/${PHONE}/registrations/${TYPE}`, auth = `ApplePass ${pass.authenticationToken}`;
  assert.equal(pass.webServiceURL, `${base}/api/carteira`);
  assert.equal((await call(`${route}/${number}`, { method: 'POST', body: { pushToken: PUSH }, auth: 'ApplePass errada' })).status, 401);
  assert.equal((await call(`${route}/${number}`, { method: 'POST', body: { pushToken: PUSH }, auth })).status, 201);
  assert.equal((await call(`${route}/${number}`, { method: 'POST', body: { pushToken: PUSH }, auth })).status, 200);
  const list = await (await call(route)).json();
  assert.deepEqual(list.serialNumbers, [number]);
  assert.equal((await call(`${route}?passesUpdatedSince=${list.lastUpdated}`)).status, 204);

  await club.receiveSales({ sales: [sale('v2', 180)] });
  await until(() => touches.length, 'o toque na Apple');
  assert.deepEqual(touches[0], [`/3/device/${PUSH}`, TYPE]);
  assert.deepEqual((await (await call(`${route}?passesUpdatedSince=${list.lastUpdated}`)).json()).serialNumbers, [number]);
  assert.equal((await call(`/api/carteira/v1/passes/${TYPE}/${number}`)).status, 401);
  const fresh = await call(`/api/carteira/v1/passes/${TYPE}/${number}`, { auth });
  const next = JSON.parse(strFromU8(unzipSync(new Uint8Array(await fresh.arrayBuffer()))['pass.json']));
  assert.deepEqual([next.storeCard.headerFields[0].value, next.storeCard.secondaryFields[1].value], ['1.030', 'R$ 10 pronto']);
  assert.equal(next.authenticationToken, pass.authenticationToken);
  assert.equal((await call('/api/carteira/v1/log', { method: 'POST', body: { logs: ['teste'] } })).status, 200);
});

test('Android: cria o cartão no Google, atualiza e só avisa na tela quando ganha pontos', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  Object.assign(config.wallet.google, { issuerId: '3388', credentials: JSON.stringify({ client_email: 'teste@exemplo.iam', private_key: privateKey }) });
  assert.equal((await club.clubConfig()).wallet.google, true);
  const { url } = await wallet.walletLink(await member(), { kind: 'google' });
  assert.ok(url.startsWith('https://pay.google.com/gp/v/save/') && url.length < 1800);
  const [head, body, mark] = url.split('/save/')[1].split('.');
  assert.ok(crypto.verify('RSA-SHA256', Buffer.from(`${head}.${body}`), publicKey, Buffer.from(mark, 'base64url')));
  assert.deepEqual(JSON.parse(Buffer.from(body, 'base64url')).payload.loyaltyObjects, [{ id: `3388.${number}`, classId: '3388.clube' }]);
  assert.equal(google.docs.get('3388.clube').programName, 'Clube');
  const saved = google.docs.get(`3388.${number}`);
  assert.equal(saved.loyaltyPoints.balance.int, 1030);
  assert.ok(!JSON.stringify([...google.docs]).includes('52998224725'));
  const strip = await realFetch(saved.heroImage.sourceUri.uri);
  assert.deepEqual([strip.status, strip.headers.get('content-type')], [200, 'image/png']);
  assert.equal((await call('/api/club/wallet/selos-11.png')).status, 404);

  google.calls.length = 0;
  await club.redeem(await member(), { rewardId: 'vale-10', requestId: 'toque-0001' });
  await until(() => google.calls.length, 'a troca chegar ao Google');
  assert.equal(google.calls[0].body.notifyPreference, undefined);
  assert.match(google.calls[0].body.secondaryLoyaltyPoints.balance.string, /^R\$ 10 até \d\d\/\d\d$/);
  google.calls.length = 0;
  await club.receiveSales({ sales: [sale('v3', 70)] });
  await until(() => google.calls.length, 'a compra chegar ao Google');
  assert.deepEqual([google.calls[0].body.notifyPreference, google.calls[0].body.loyaltyPoints.balance.int], ['NOTIFY_ON_UPDATE', 100]);
});

test('caixa: acha pelo cartão e recebe o CPF para a venda; quem só consulta não recebe', async () => {
  const found = await club.findMember({ ...owner, role: 'cashier' }, { card: `SR${number}` });
  assert.deepEqual([found.member.name, found.cpf, found.member.cpf], ['Maria Aparecida de Souza', CPF, '***.982.247-**']);
  assert.equal((await club.findMember({ ...owner, role: 'site' }, { card: number })).cpf, undefined);
  assert.equal((await club.findMember(owner, { cpf: CPF })).cpf, undefined, 'pelo CPF, segue escondido');
  assert.equal((await club.findMember(owner, { card: makeCardNumber('9999999') })).member, null);
  await assert.rejects(() => club.findMember(owner, { card: '12345678901' }), /número do cartão/);
});

test('Apple e Google fora do ar não atrapalham a venda; aparelho que sumiu é esquecido', async () => {
  const errors = console.error, seen = []; console.error = (...a) => seen.push(a.join(' '));
  const mocked = globalThis.fetch;
  globalThis.fetch = (url, options) => (String(url).includes('walletobjects') ? Promise.reject(new Error('sem rede')) : mocked(url, options));
  await assert.rejects(async () => wallet.walletLink(await member(), { kind: 'google' }), e => e.status === 503 && /não respondeu agora/.test(e.message));
  seen.length = 0;
  config.wallet.apple.pushUrl = 'http://127.0.0.1:1';
  assert.equal((await club.receiveSales({ sales: [sale('v4', 10)] })).credited, 1);
  await until(() => seen.length >= 2, 'os dois erros no log');
  globalThis.fetch = mocked;
  config.wallet.apple.pushUrl = `http://127.0.0.1:${apns.address().port}`;
  appleSays = 410;
  await club.receiveSales({ sales: [sale('v5', 10)] });
  await until(async () => !(await getStore().list(C.clubWallets)).length, 'esquecer o aparelho');
  appleSays = 200;
  console.error = errors;
  assert.equal((await member()).points, 120);
});

test('apagou a conta: o cartão no celular perde o nome, os pontos e o código', async () => {
  const auth = `ApplePass ${pass.authenticationToken}`;
  await call(`/api/carteira/v1/devices/${PHONE}/registrations/${TYPE}/${number}`, { method: 'POST', body: { pushToken: PUSH }, auth });
  google.calls.length = touches.length = 0;
  await club.deleteAccount(await member(), { password: 'rural2026' });
  await until(() => google.calls.length && touches.length, 'avisar os dois');
  assert.deepEqual([google.calls[0].body.state, google.calls[0].body.barcode], ['INACTIVE', null]);
  assert.ok(!JSON.stringify(google.calls).includes('Maria'));
  const last = await call(`/api/carteira/v1/passes/${TYPE}/${number}`, { auth });
  const text = strFromU8(unzipSync(new Uint8Array(await last.arrayBuffer()))['pass.json']);
  assert.ok(JSON.parse(text).voided && !text.includes('Maria') && !text.includes('barcodes'));
  assert.equal((await club.findMember(owner, { card: number })).member, null);
  assert.equal((await call(`/api/carteira/v1/devices/${PHONE}/registrations/${TYPE}/${number}`, { method: 'DELETE', auth })).status, 200);
  assert.equal((await getStore().list(C.clubWallets)).length, 0);
});

test.after(() => { globalThis.fetch = realFetch; server.close(); server.closeAllConnections(); apns.close(); fs.rmSync(dir, { recursive: true, force: true }); });
