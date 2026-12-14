# Clube Shopping Rural: ler as vendas do UniPlus (só leitura)

Roteiro para rodar **no computador da loja** (o que tem o UniPlus), com o Codex ou o Claude Code.
Objetivo: descobrir onde o UniPlus guarda **a venda, o CPF do cliente, os itens e os descontos**,
para o conector mandar ao portal as compras de quem é do clube.

**O que muda e o que não muda**
- O portal **nunca grava** no banco do UniPlus.
- O caixa continua igual: digita o CPF na nota e, quando o cliente usar um vale, dá um desconto comum.
- Com essas vendas o portal dá os pontos, o cashback (inclusive o "preço de sócio" que volta em
  cashback), a raspadinha e os números do sorteio, e confere se os vales foram usados.

Copie o bloco abaixo e cole no Codex/Claude Code aberto na máquina da loja.

```text
Você vai MAPEAR, só lendo, onde o UniPlus guarda as vendas, nesta máquina da loja (Windows).
Responda tudo em português do Brasil. Projeto: Portal Shopping Rural (leia AGENTS.md e
docs/CLUBE_LEITURA_VENDAS.md no repositório C:\ShoppingRural\portal, se existir).

## Regras (não negocie nenhuma)
- SÓ LEITURA. Nunca rode INSERT, UPDATE, DELETE, ALTER, CREATE, DROP, TRUNCATE, GRANT, VACUUM,
  nem nada que mude o banco ou os arquivos do UniPlus.
- Toda consulta roda dentro de uma transação somente leitura e com tempo limite. No PostgreSQL:
    BEGIN TRANSACTION READ ONLY; SET LOCAL statement_timeout = '15s'; <consulta>; ROLLBACK;
  Em outro banco, use o equivalente (usuário só leitura, transação read only).
- Sempre com LIMIT (no máximo 20 linhas) e nunca SELECT * em tabela de clientes.
- Não mostre dados de cliente. CPF, nome, telefone, e-mail e endereço aparecem MASCARADOS
  (ex.: CPF ***.456.***-**, nome "J*** S***"). Valores, datas e códigos de produto podem aparecer.
- Não grave senha nem conexão em arquivo do repositório. Não faça commit nem push.
- Não pare, reinicie nem atualize o UniPlus nem os serviços dele.
- Pare e me mostre o resultado ao fim de cada etapa.

## 1. Achar o banco e a conexão
- A API local que já entrega os produtos ao portal (GET http://127.0.0.1:3001/api/erp/products)
  lê esse mesmo banco. Ache o programa/serviço dela e a configuração de conexão (tipo de banco,
  servidor, porta, nome do banco). Me diga o TIPO do banco e ONDE está a configuração; não me
  mostre a senha.
- Confirme se o usuário usado é só leitura. Se não for, me avise antes de seguir.

## 2. Achar as tabelas de venda
Procure no catálogo do banco (information_schema ou equivalente) tabelas e colunas cujo nome tenha:
venda, cupom, nfce, nota, documento, movimento, pedido, item, cliente, consumidor, cpf, cnpj,
desconto, cancel, pdv, caixa. Me mostre só NOMES de tabelas e colunas (com o tipo de cada coluna).

## 3. Entender uma venda de verdade (mascarada)
Com as tabelas candidatas, me mostre para as 5 vendas mais recentes:
- cabeçalho: id da venda, data e hora, número do caixa/PDV, total bruto, desconto total, total
  líquido, situação (finalizada, cancelada, devolvida), e o CPF do consumidor MASCARADO
  (só para eu ver em que coluna ele fica e se vem com pontos ou só números);
- itens: código do produto (o mesmo "sku"/"codigo" de /api/erp/products), quantidade, unidade/
  embalagem, preço unitário, desconto do item, total do item;
- formas de pagamento (se houver tabela), só o tipo e o valor.
Diga como se ligam (qual coluna une cabeçalho, itens e pagamentos).

## 4. Responder estas perguntas
1. O CPF digitado no caixa ("CPF na nota") fica gravado em qual tabela/coluna? E quando a venda é
   para um cliente cadastrado no UniPlus, o CPF vem do cadastro (qual tabela)?
2. Como sei que uma venda está FINALIZADA (e não aberta, cancelada ou devolvida)?
3. Existe uma coluna que só cresce (id sequencial ou data de alteração) para ler "só o que é novo"
   desde a última leitura?
4. O desconto que o caixa dá no total da venda aparece em qual coluna? E o desconto por item?
5. Quantas vendas por dia, em média, têm CPF? (só o número)
6. Vendas canceladas depois de fechadas mudam a situação na mesma linha ou criam outra?
7. **A venda EM ANDAMENTO (ainda não finalizada) já fica no banco?** Esta é a mais importante.
   Combine com a loja e faça o teste junto com quem está no caixa, numa venda de teste que depois
   será cancelada pelo próprio caixa (você NÃO cancela nada, só lê):
   a) o caixa abre uma venda e digita um CPF de teste, sem passar nenhum item;
   b) você procura essa venda aberta no banco (só leitura): ela aparece? Em qual tabela? O CPF já
      está gravado nela? Qual coluna diz que ela está "aberta"?
   c) o caixa passa 1 item: o item aparece no banco antes de finalizar?
   d) o caixa cancela a venda de teste. Confirme como ela ficou no banco.
   Me diga quanto tempo leva entre o caixa digitar o CPF e o CPF aparecer no banco.
8. Em que momento o caixa digita o CPF: no começo da venda ou só na hora de pagar?

## 5. Me entregar
- O SQL de UMA consulta só leitura que devolve as vendas finalizadas com CPF a partir de um ponto
  (id ou data), já unindo cabeçalho + itens + desconto, limitada a 200 vendas por vez.
- Não implemente nada no conector ainda. Eu reviso antes.
```

## Como o caixa fica sabendo que o CPF tem benefício

O caixa trabalha no UniPlus, e o UniPlus não sabe do clube. Por isso fica no caixa uma **janela do
clube**: num cantinho da tela do computador do caixa ou num tablet ao lado. Ela acende sozinha.

1. O caixa digita o CPF no UniPlus, como sempre.
2. O conector, lendo o banco a cada 2 ou 3 segundos, vê a **venda aberta** com aquele CPF
   (depende da pergunta 7 do roteiro) e avisa o portal.
3. Se o CPF é do clube, a janela acende, com bipe: "**João é do clube. Tem R$ 22,40 para usar**
   (vale R$ 10 + cashback R$ 12,40; compra mínima R$ 100)". Se não é, ela não faz nada.
4. Na mesma hora o celular do cliente recebe: "Você está no caixa da Shopping Rural. Tem R$ 22,40
   para usar: peça ao caixa." Assim os dois ficam sabendo.
5. O caixa dá o desconto comum no UniPlus e toca em "Desconto dado" na janela. Depois o portal
   confere lendo a venda fechada.

**Se a venda aberta não ficar no banco** (só aparece depois de finalizada), a janela tem um campo
"CPF do cliente": o caixa digita o CPF ali também, ou lê o QR do app. Funciona, mas é um passo a
mais para o caixa.

Quanto menos coisa o caixa precisar fazer, melhor. Por isso o **preço de sócio** e o **leve 3 pague 2**
viram **cashback que volta sozinho** (nada a fazer no caixa). O caixa só age quando o cliente tem
saldo para usar, e a janela avisa.

## Depois: o que o conector manda ao portal

Quando a consulta estiver validada, o conector (`connector/uniplus-sync.js`) ganha uma segunda
leitura, a cada poucos minutos, e manda ao portal **só as vendas com CPF**:

```json
POST /api/connector/uniplus/sales   (Authorization: Bearer CONNECTOR_TOKEN)
{
  "since": "<id ou data da última venda lida>",
  "sales": [
    {
      "id": "<id da venda no UniPlus>",
      "at": "2026-12-02T14:32:00-03:00",
      "cpf": "12345678900",
      "status": "finalizada | cancelada",
      "gross": 120.00, "discount": 10.00, "total": 110.00,
      "items": [{ "sku": "14926", "qty": 2, "unitPrice": 68.00, "discount": 0, "total": 136.00 }]
    }
  ]
}
```

- O portal **guarda só as vendas de quem é do clube** e descarta as outras na hora (LGPD: o CPF de
  quem não é sócio não fica guardado).
- A mesma venda pode chegar duas vezes (mesmo `id`): o portal não credita em dobro.
- Venda cancelada depois tira os pontos, o cashback e os números que ela deu.
- O desconto da venda é comparado com os códigos usados na tela **Balcão**, para conferir os vales.
