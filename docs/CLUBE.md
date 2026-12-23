# Clube Shopping Rural (fidelidade)

App dos clientes: `C:\Projetos\Clube Shopping Rural` (iPhone, Android e navegador). O portal guarda e decide tudo;
o app só mostra. O UniPlus é **só lido**. Leitura das vendas: `docs/CLUBE_LEITURA_VENDAS.md`.

**Situação em 22/12/2026:** servidor e app prontos e testados com dados de exemplo. **Desligado** até o dono salvar
as regras (`enabled`). Os valores de `DEFAULT_CLUB` são ponto de partida, não decisão da loja. Telas do portal, janela
do caixa e leitura das vendas prontas. A leitura das vendas fechadas está ligada na loja; faltam: atualizar o
conector da loja (pedidos do vendedor e notas), ligar os avisos no Android (arquivo do Firebase, README do app), regras do dono e textos
legais. O app de iPhone monta na nuvem sem erro (simulador; ainda sem assinatura da Apple).

## Peças
- `public/shared/club.js`: contas (CPF, pontos, cashback). Dinheiro em **centavos**.
- `server/services/club.js`: tudo o mais. Saldo só muda dentro de `store.transaction`.
- `public/js/views/club-rules.js` (`#/clube`): regras. Dono muda, gerente consulta. "Salvar" não abre nem fecha o clube.
- `public/js/views/club-desk.js` (`#/caixa`): janela do caixa. `/?mini=1#/caixa` é a versão sem menu, usada em "Deixar
  sempre na frente" (janela por cima do UniPlus no Chrome e no Edge). Por isso `X-Frame-Options` é `SAMEORIGIN`.
- `server/services/club-notices.js`: avisos no celular do sócio. `server/services/club-receipts.js`: "Esqueci de falar o CPF".
- `connector/vendas.js`: lê vendas fechadas, pedidos do vendedor e notas lançadas no app. `npm run vendas:testar` confere as consultas sem mandar nada.
- `tests/club.test.js`, `tests/club-sales.test.js`, `tests/club-visit.test.js`.

## Regras
- Pontos = total pago x `pointsPerReal`, arredondado para baixo. Só compras depois do cadastro.
- Preço de sócio = cashback: a pessoa paga normal e a diferença por unidade volta (`offers`, com limite por compra). `group` (`OFFER_GROUPS`) alimenta os filtros do app; sem grupo, a oferta só aparece em Todas.
- O preço "de" da oferta acompanha o UniPlus (até 1 h de atraso). Se a loja baixou até o preço de sócio, a oferta sai do app.
- Vale: troca de pontos, com compra mínima e validade. Um vale por compra, junto com cashback se quiser.
- Venda repetida não conta de novo; cancelada ou devolvida em parte acerta a diferença.
- CPF de quem não é sócio é descartado, não fica guardado (vendas fechadas e abertas).
- "Desconto dado" fica em `pendingUses` do sócio até a venda chegar. Casa pela mesma venda (`saleId`) ou pela hora (1 h
  antes a 2 h depois) e marca `checked` no uso: conferido, ou quanto saiu de verdade.
- **Aviso na loja**: o vendedor salva o pedido com CPF, o conector vê em até 3 s e o sócio que ligou os avisos recebe: saldo
  para usar nesta compra; senão, pontos que já valem um vale; senão, boas-vindas com os pontos da compra. Um por visita (4 h).
- Na janela do caixa os pedidos aparecem em lista e o caixa toca no nome. Não acendem sozinhos: o mesmo pedido aparece nos três
  caixas. Pedido cancelado (`dav.status` 3) fica marcado, sem toque nem desconto, até 45 min depois de criado. Lista recolhida, com
  os 10 clientes mais recentes. O pedido pago fica mais 4 min na lista depois de sair do banco, e o cliente aberto fica até "Outro cliente".
- **Esqueci de falar o CPF** (`receiptDays`, 0 desliga; `receiptsPerMonth`): o sócio lê o QR da nota ou digita os 44 números. O
  portal guarda só a chave; o conector acha a venda (a cada 20 s) e devolve. Só nota sem CPF, de depois do cadastro, dentro do
  prazo, uma vez só. Nota recusada não conta no limite. Por 10 dias, de hora em hora, confere se foi cancelada ou devolvida.
- Papel **Vendas na internet** (`site`): abre `#/caixa` só para consulta (`DESK_VIEWERS`); não dá desconto, não desfaz, não cria senha.
- Papel **Caixa** (`cashier`): só entra em rota com `cashier: true` (`server/router.js`); não vê CPF inteiro, celular nem
  cria senha provisória. As regras do Firestore (`firebase/firestore.rules`) também fecham o resto para ele: **publicar
  essas regras no Firebase antes de cadastrar o primeiro Caixa**.
- Senha: 8 ou mais; 5 erros bloqueiam por 15 min; esqueceu, o balcão cria uma provisória com documento na mão.
- Apagar a conta remove cadastro, compras e sessões; o registro do caixa fica sem nome.

## Rotas
| Rota | Quem |
|---|---|
| `GET /api/club/config` | pública: regras e ofertas |
| `POST /api/club/signup`, `/login` | pública, com limite de tentativas |
| `GET/PATCH /api/club/me`, `POST /me/password`, `/me/delete`, `/redeem`, `/logout` | sócio (sessão própria) |
| `POST /api/club/me/device`, `/me/device/remove` | sócio: liga e desliga os avisos neste celular |
| `POST /api/club/receipts`, `GET /api/club/receipts/:id` | sócio: lança a nota e acompanha |
| `GET/PUT /api/settings/club` | dono e gerente leem; só o dono muda |
| `GET /api/club/desk/now`, `POST /api/club/desk/find`, `/use`, `/uses/:id/undo` | dono, gerente e caixa |
| `POST /api/club/desk/members/:id/password` | dono e gerente |
| `POST /api/connector/uniplus/sales` | conector: vendas fechadas |
| `POST /api/connector/uniplus/checkout` | conector: `{ open: [{ id, pdv, order, cpf, total }] }`, a lista inteira de quem está comprando agora com CPF |
| `POST /api/connector/uniplus/receipts` | conector: `{ results: [{ id, sale }], recheck }`; responde as notas a procurar |

## Coleções
`settings/club`, `clubMembers` (id = resumo do CPF), `clubSessions`, `clubSales`, `clubUses`, `clubCheckout`
(um documento, `now`: sócios comprando agora; vale por 5 min sem notícia),
`clubDevices` (celulares com avisos), `clubReceipts` (notas lançadas; só a chave, nunca o CPF). Só o servidor lê. Das telas ao vivo
(`server/live.js`), só `clubCheckout` avisa.

`CLUB_ALLOWED_ORIGINS`: endereço da versão que abre no navegador (os do app instalado já estão liberados).
`CLUB_INVITE`: código do link de convite (`https://…/?convite=CÓDIGO`), que cadastra com o clube fechado. Apagar depois dos testes.
Demonstração: CPF 529.982.247-25, senha `clube-demo`.
