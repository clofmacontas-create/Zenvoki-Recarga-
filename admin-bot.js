const TelegramBot = require("node-telegram-bot-api");
const { db } = require("./database");

const TOKEN = process.env.ADMIN_BOT_TOKEN;
const ADMIN_ID = String(process.env.ADMIN_TELEGRAM_ID || "");

if (!TOKEN) {
  throw new Error("Configure ADMIN_BOT_TOKEN.");
}

if (!ADMIN_ID || ADMIN_ID === "undefined") {
  throw new Error("Configure ADMIN_TELEGRAM_ID.");
}

const bot = new TelegramBot(TOKEN, { polling: true });

function autorizado(msg) {
  return String(msg.from.id) === ADMIN_ID;
}

bot.onText(/^\/start$/, (msg) => {
  if (!autorizado(msg)) return;

  bot.sendMessage(msg.chat.id,
    "🔐 TOP RECARGAS ADM\n\n" +
    "Escolha uma consulta:\n\n" +
    "/vendas - Pagamentos aprovados\n" +
    "/clientes - Total de clientes\n" +
    "/pedidos - Últimos pedidos"
  );
});

bot.onText(/^\/vendas$/, (msg) => {
  if (!autorizado(msg)) return;

  try {
    const r = db.prepare(`
      SELECT COUNT(*) AS total,
             COALESCE(SUM(valor_centavos), 0) AS valor
      FROM cobrancas_pix
      WHERE status = 'aprovado'
    `).get();

    const recargas = db.prepare(`
      SELECT COUNT(*) AS total,
             COALESCE(SUM(valor_centavos), 0) AS valor
      FROM cobrancas_pix_recarga
      WHERE status = 'aprovado'
    `).get();

    bot.sendMessage(msg.chat.id,
      "💰 PAGAMENTOS APROVADOS\n\n" +
      `Carteira: ${r.total} pagamentos — R$ ${(r.valor / 100).toFixed(2)}\n` +
      `Recargas: ${recargas.total} pagamentos — R$ ${(recargas.valor / 100).toFixed(2)}\n\n` +
      `Total: R$ ${((r.valor + recargas.valor) / 100).toFixed(2)}`
    );
  } catch (e) {
    console.error("Erro vendas ADM:", e);
    bot.sendMessage(msg.chat.id, "Não foi possível consultar as vendas.");
  }
});

bot.onText(/^\/clientes$/, (msg) => {
  if (!autorizado(msg)) return;

  try {
    const r = db.prepare(`
      SELECT COUNT(*) AS total,
             COALESCE(SUM(saldo_centavos), 0) AS saldo
      FROM usuarios
    `).get();

    bot.sendMessage(msg.chat.id,
      "👥 CLIENTES\n\n" +
      `Cadastrados: ${r.total}\n` +
      `Saldo total nas carteiras: R$ ${(r.saldo / 100).toFixed(2)}`
    );
  } catch (e) {
    console.error("Erro clientes ADM:", e);
    bot.sendMessage(msg.chat.id, "Não foi possível consultar os clientes.");
  }
});

bot.onText(/^\/pedidos$/, (msg) => {
  if (!autorizado(msg)) return;

  try {
    const pedidos = db.prepare(`
      SELECT codigo, operadora, valor_centavos,
             status, pagamento_status, criado_em
      FROM pedidos
      ORDER BY id DESC
      LIMIT 10
    `).all();

    if (!pedidos.length) {
      return bot.sendMessage(msg.chat.id, "Nenhum pedido encontrado.");
    }

    const texto = pedidos.map(p =>
      `Código: ${p.codigo}\n` +
      `${p.operadora} — R$ ${(p.valor_centavos / 100).toFixed(2)}\n` +
      `Pagamento: ${p.pagamento_status}\n` +
      `Pedido: ${p.status}\n`
    ).join("\n");

    bot.sendMessage(msg.chat.id, "📦 ÚLTIMOS PEDIDOS\n\n" + texto);
  } catch (e) {
    console.error("Erro pedidos ADM:", e);
    bot.sendMessage(msg.chat.id, "Não foi possível consultar os pedidos.");
  }
});

bot.on("polling_error", (erro) => {
  console.error("Erro de conexão do bot ADM:", erro.message);
});

console.log("🔐 TOP RECARGAS ADM iniciado!");
