const { DatabaseSync } = require("node:sqlite");
const path = require("path");

const db = new DatabaseSync(path.join(__dirname, "pedidos.db"));

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS usuarios (
    telegram_id TEXT PRIMARY KEY,
    nome TEXT,
    saldo_centavos INTEGER NOT NULL DEFAULT 0
      CHECK(saldo_centavos >= 0),
    criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS pedidos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    codigo TEXT NOT NULL UNIQUE,
    telegram_id TEXT NOT NULL,
    operadora TEXT NOT NULL,
    valor_centavos INTEGER NOT NULL CHECK(valor_centavos > 0),
    numero TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'aguardando_pagamento',
    pagamento_status TEXT NOT NULL DEFAULT 'pendente',
    criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(telegram_id) REFERENCES usuarios(telegram_id)
  );

  CREATE TABLE IF NOT EXISTS movimentacoes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_id TEXT NOT NULL,
    tipo TEXT NOT NULL,
    valor_centavos INTEGER NOT NULL CHECK(valor_centavos > 0),
    pedido_codigo TEXT,
    descricao TEXT,
    criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(telegram_id) REFERENCES usuarios(telegram_id)
  );

  CREATE INDEX IF NOT EXISTS idx_pedidos_usuario
    ON pedidos(telegram_id);

  CREATE INDEX IF NOT EXISTS idx_mov_usuario
    ON movimentacoes(telegram_id);
`);


db.exec(`
  CREATE TABLE IF NOT EXISTS cobrancas_pix (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    external_reference TEXT NOT NULL UNIQUE,
    payment_id TEXT UNIQUE,
    telegram_id TEXT NOT NULL,
    valor_centavos INTEGER NOT NULL CHECK(valor_centavos >= 500),
    status TEXT NOT NULL DEFAULT 'pendente',
    creditado_em TEXT,
    criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(telegram_id) REFERENCES usuarios(telegram_id)
  );

  CREATE INDEX IF NOT EXISTS idx_cobrancas_pix_usuario
    ON cobrancas_pix(telegram_id);
`);


// Migração automática das colunas necessárias ao PIX direto.
const colunasPix = new Set(
  db.prepare("PRAGMA table_info(cobrancas_pix)").all().map(c => c.name)
);

for (const [nome, definicao] of [
  ["preference_id", "TEXT"],
  ["init_point", "TEXT"],
  ["checkout_status", "TEXT NOT NULL DEFAULT 'aguardando'"],
  ["payer_email", "TEXT"],
  ["qr_code", "TEXT"],
  ["qr_code_base64", "TEXT"],
  ["date_of_expiration", "TEXT"],
  ["aviso_credito_enviado", "INTEGER NOT NULL DEFAULT 0"]
]) {
  if (!colunasPix.has(nome)) {
    db.exec(`ALTER TABLE cobrancas_pix ADD COLUMN ${nome} ${definicao}`);
  }
}

// Migração automática do bloqueio de clientes.
const colunasUsuarios = new Set(
  db.prepare("PRAGMA table_info(usuarios)").all().map(c => c.name)
);

for (const [nome, definicao] of [
  ["bloqueado", "INTEGER NOT NULL DEFAULT 0"],
  ["motivo_bloqueio", "TEXT"],
  ["bloqueado_em", "TEXT"]
]) {
  if (!colunasUsuarios.has(nome)) {
    db.exec(`ALTER TABLE usuarios ADD COLUMN ${nome} ${definicao}`);
  }
}

const buscarUsuario = db.prepare(`
  SELECT telegram_id, nome, saldo_centavos
  FROM usuarios
  WHERE telegram_id = ?
`);

const cadastrarUsuario = db.prepare(`
  INSERT INTO usuarios (telegram_id, nome)
  VALUES (?, ?)
  ON CONFLICT(telegram_id)
  DO UPDATE SET nome = excluded.nome
`);

function registrarUsuario(telegramId, nome) {
  cadastrarUsuario.run(String(telegramId), String(nome || ""));
  return buscarUsuario.get(String(telegramId));
}

function consultarBloqueioUsuario(telegramId) {
  return db.prepare(`
    SELECT telegram_id, nome, bloqueado, motivo_bloqueio, bloqueado_em
    FROM usuarios WHERE telegram_id = ?
  `).get(String(telegramId));
}

function bloquearUsuario(telegramId, motivo) {
  const resultado = db.prepare(`
    UPDATE usuarios
    SET bloqueado = 1,
        motivo_bloqueio = ?,
        bloqueado_em = CURRENT_TIMESTAMP
    WHERE telegram_id = ?
  `).run(String(motivo || "Bloqueio administrativo"), String(telegramId));

  return resultado.changes === 1;
}

function desbloquearUsuario(telegramId) {
  const resultado = db.prepare(`
    UPDATE usuarios
    SET bloqueado = 0,
        motivo_bloqueio = NULL,
        bloqueado_em = NULL
    WHERE telegram_id = ?
  `).run(String(telegramId));

  return resultado.changes === 1;
}

function consultarSaldo(telegramId) {
  const usuario = buscarUsuario.get(String(telegramId));
  return usuario ? usuario.saldo_centavos : 0;
}


function criarCobrancaPix(externalReference, telegramId, valorCentavos) {
  if (!Number.isInteger(valorCentavos) || valorCentavos < 500) {
    throw new Error("O valor mínimo é R$ 5,00.");
  }

  const usuario = buscarUsuario.get(String(telegramId));
  if (!usuario) throw new Error("Usuário não cadastrado.");

  db.prepare(`
    INSERT INTO cobrancas_pix
      (external_reference, telegram_id, valor_centavos)
    VALUES (?, ?, ?)
  `).run(String(externalReference), String(telegramId), valorCentavos);
}

function vincularPagamentoPix(externalReference, paymentId) {
  const resultado = db.prepare(`
    UPDATE cobrancas_pix
    SET payment_id = ?
    WHERE external_reference = ?
      AND status = 'pendente'
      AND (payment_id IS NULL OR payment_id = ?)
  `).run(
    String(paymentId),
    String(externalReference),
    String(paymentId)
  );

  return resultado.changes === 1;
}

// Chamar somente depois de consultar e validar o pagamento aprovado no Mercado Pago.
function confirmarPagamentoPix(paymentId, externalReference, valorCentavos) {
  db.exec("BEGIN IMMEDIATE");

  try {
    const cobranca = db.prepare(`
      SELECT * FROM cobrancas_pix
      WHERE payment_id = ? AND external_reference = ?
    `).get(String(paymentId), String(externalReference));

    if (!cobranca ||
        cobranca.valor_centavos !== valorCentavos ||
        cobranca.status !== "pendente" ||
        cobranca.creditado_em !== null) {
      db.exec("ROLLBACK");
      return false;
    }

    const credito = db.prepare(`
      UPDATE usuarios
      SET saldo_centavos = saldo_centavos + ?
      WHERE telegram_id = ?
    `).run(valorCentavos, cobranca.telegram_id);

    if (credito.changes !== 1) {
      throw new Error("Não foi possível creditar o saldo do usuário.");
    }

    db.prepare(`
      INSERT INTO movimentacoes
        (telegram_id, tipo, valor_centavos, descricao)
      VALUES (?, 'credito_pix', ?, 'Adição de saldo via PIX')
    `).run(cobranca.telegram_id, valorCentavos);

    const atualizacao = db.prepare(`
      UPDATE cobrancas_pix
      SET status = 'aprovado', creditado_em = CURRENT_TIMESTAMP
      WHERE id = ?
        AND status = 'pendente'
        AND creditado_em IS NULL
    `).run(cobranca.id);

    if (atualizacao.changes !== 1) {
      throw new Error("Não foi possível confirmar a cobrança.");
    }

    db.exec("COMMIT");
    return true;
  } catch (erro) {
    db.exec("ROLLBACK");
    throw erro;
  }
}

function salvarDadosPix(
  externalReference,
  payerEmail,
  qrCode,
  qrCodeBase64,
  dateOfExpiration
) {
  if (
    !externalReference ||
    !payerEmail ||
    !qrCode ||
    !qrCodeBase64 ||
    !dateOfExpiration
  ) {
    throw new Error("Dados do PIX incompletos.");
  }

  const resultado = db.prepare(`
    UPDATE cobrancas_pix
    SET payer_email = ?,
        qr_code = ?,
        qr_code_base64 = ?,
        date_of_expiration = ?,
        checkout_status = 'criado'
    WHERE external_reference = ?
      AND status = 'pendente'
      AND (checkout_status IS NULL OR checkout_status = 'aguardando')
  `).run(
    String(payerEmail),
    String(qrCode),
    String(qrCodeBase64),
    String(dateOfExpiration),
    String(externalReference)
  );

  return resultado.changes === 1;
}

function listarCobrancasPixPendentes() {
  return db.prepare(`
    SELECT id, external_reference, payment_id,
           telegram_id, valor_centavos, payer_email,
           qr_code, date_of_expiration, checkout_status
    FROM cobrancas_pix
    WHERE status = 'pendente'
      AND checkout_status IN ('aguardando', 'criado')
    ORDER BY id ASC
  `).all();
}


function buscarCobrancaPix(externalReference) {
  return db.prepare(`
    SELECT *
    FROM cobrancas_pix
    WHERE external_reference = ?
  `).get(String(externalReference));
}

function buscarCobrancaPixPendente(telegramId) {
  return db.prepare(`
    SELECT *
    FROM cobrancas_pix
    WHERE telegram_id = ?
      AND status = 'pendente'
      AND checkout_status IN ('aguardando', 'criado')
    ORDER BY id DESC
    LIMIT 1
  `).get(String(telegramId));
}

function listarAvisosPixPendentes() {
  return db.prepare(`
    SELECT id, external_reference, telegram_id, valor_centavos
    FROM cobrancas_pix
    WHERE status = 'aprovado'
      AND aviso_credito_enviado = 0
    ORDER BY id ASC
  `).all();
}

function marcarAvisoPixEnviado(id) {
  const resultado = db.prepare(`
    UPDATE cobrancas_pix
    SET aviso_credito_enviado = 1
    WHERE id = ?
      AND status = 'aprovado'
      AND aviso_credito_enviado = 0
  `).run(Number(id));

  return resultado.changes === 1;
}

function fecharBanco() {
  db.close();
}

module.exports = {
  db,
  registrarUsuario,
  consultarSaldo,
  consultarBloqueioUsuario,
  bloquearUsuario,
  desbloquearUsuario,
  criarCobrancaPix,
  vincularPagamentoPix,
  confirmarPagamentoPix,
  salvarDadosPix,
  listarCobrancasPixPendentes,
  listarAvisosPixPendentes,
  marcarAvisoPixEnviado,
  buscarCobrancaPix,
  buscarCobrancaPixPendente,
  fecharBanco
};

// SISTEMA DE INDICAÇÕES TOP RECARGAS
db.exec(`
  CREATE TABLE IF NOT EXISTS indicacoes (
    indicado_id TEXT PRIMARY KEY,
    indicador_id TEXT NOT NULL,
    bonus_centavos INTEGER NOT NULL DEFAULT 100,
    bonus_pago INTEGER NOT NULL DEFAULT 0,
    criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    bonus_pago_em TEXT,
    FOREIGN KEY(indicado_id) REFERENCES usuarios(telegram_id),
    FOREIGN KEY(indicador_id) REFERENCES usuarios(telegram_id),
    CHECK(indicado_id != indicador_id)
  );

  CREATE INDEX IF NOT EXISTS idx_indicacoes_indicador
  ON indicacoes(indicador_id);
`);

function registrarIndicacao(indicadoId, indicadorId) {
  indicadoId = String(indicadoId);
  indicadorId = String(indicadorId);

  if (indicadoId === indicadorId) return false;

  if (!buscarUsuario.get(indicadoId) || !buscarUsuario.get(indicadorId)) {
    return false;
  }

  const resultado = db.prepare(`
    INSERT OR IGNORE INTO indicacoes
      (indicado_id, indicador_id)
    VALUES (?, ?)
  `).run(indicadoId, indicadorId);

  return resultado.changes === 1;
}

function consultarIndicacoes(indicadorId) {
  return db.prepare(`
    SELECT
      COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN bonus_pago = 1 THEN 1 ELSE 0 END), 0) AS pagos,
      COALESCE(SUM(CASE WHEN bonus_pago = 0 THEN 1 ELSE 0 END), 0) AS pendentes
    FROM indicacoes
    WHERE indicador_id = ?
  `).get(String(indicadorId));
}

module.exports.registrarIndicacao = registrarIndicacao;
module.exports.consultarIndicacoes = consultarIndicacoes;

function registrarUsuarioComIndicacao(telegramId, nome, indicadorId) {
  const id = String(telegramId);
  const ref = indicadorId ? String(indicadorId) : "";

  db.exec("BEGIN IMMEDIATE");

  try {
    const existente = buscarUsuario.get(id);

    if (existente) {
      cadastrarUsuario.run(id, String(nome || ""));
      db.exec("COMMIT");
      return { novo: false, indicacao: false };
    }

    cadastrarUsuario.run(id, String(nome || ""));

    let indicacao = false;

    if (ref && ref !== id && buscarUsuario.get(ref)) {
      const resultado = db.prepare(`
        INSERT OR IGNORE INTO indicacoes
          (indicado_id, indicador_id)
        VALUES (?, ?)
      `).run(id, ref);

      indicacao = resultado.changes === 1;
    }

    db.exec("COMMIT");
    return { novo: true, indicacao };
  } catch (erro) {
    db.exec("ROLLBACK");
    throw erro;
  }
}

module.exports.registrarUsuarioComIndicacao = registrarUsuarioComIndicacao;


function listarPedidosUsuario(telegramId) {
  return db.prepare(`
    SELECT codigo, operadora, valor_centavos, numero,
           status, pagamento_status, criado_em
    FROM pedidos
    WHERE telegram_id = ?
    ORDER BY id DESC
    LIMIT 10
  `).all(String(telegramId));
}

module.exports.listarPedidosUsuario = listarPedidosUsuario;

// PIX EXCLUSIVO PARA PEDIDOS DE RECARGA
db.exec(`
  CREATE TABLE IF NOT EXISTS cobrancas_pix_recarga (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    external_reference TEXT NOT NULL UNIQUE,
    pedido_codigo TEXT NOT NULL UNIQUE,
    payment_id TEXT UNIQUE,
    valor_centavos INTEGER NOT NULL CHECK(valor_centavos > 0),
    status TEXT NOT NULL DEFAULT 'pendente',
    checkout_status TEXT NOT NULL DEFAULT 'aguardando',
    qr_code TEXT,
    qr_code_base64 TEXT,
    date_of_expiration TEXT,
    aviso_enviado INTEGER NOT NULL DEFAULT 0,
    criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(pedido_codigo) REFERENCES pedidos(codigo)
  );

  CREATE INDEX IF NOT EXISTS idx_pix_recarga_status
  ON cobrancas_pix_recarga(status, checkout_status);
`);

function criarPedidoComPixRecarga(
  codigo, telegramId, operadora, valorNominalCentavos,
  numero, externalReference, valorPagamentoCentavos
) {
  if (
    !Number.isInteger(valorNominalCentavos) ||
    valorNominalCentavos <= 0 ||
    !Number.isInteger(valorPagamentoCentavos) ||
    valorPagamentoCentavos <= 0
  ) {
    throw new Error("Valores do pedido inválidos.");
  }

  const existente = db.prepare(`
    SELECT p.telegram_id, p.operadora, p.valor_centavos, p.numero,
           c.valor_centavos AS valor_pagamento
    FROM pedidos p
    JOIN cobrancas_pix_recarga c ON c.pedido_codigo = p.codigo
    WHERE p.codigo = ?
  `).get(String(codigo));

  if (existente) {
    if (
      String(existente.telegram_id) !== String(telegramId) ||
      existente.operadora !== String(operadora) ||
      existente.valor_centavos !== valorNominalCentavos ||
      existente.numero !== String(numero) ||
      existente.valor_pagamento !== valorPagamentoCentavos
    ) throw new Error("Pedido existente com dados diferentes.");
    return true;
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(`
      INSERT INTO pedidos
        (codigo, telegram_id, operadora, valor_centavos, numero)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      String(codigo), String(telegramId), String(operadora),
      valorNominalCentavos, String(numero)
    );

    db.prepare(`
      INSERT INTO cobrancas_pix_recarga
        (external_reference, pedido_codigo, valor_centavos)
      VALUES (?, ?, ?)
    `).run(
      String(externalReference), String(codigo), valorPagamentoCentavos
    );

    db.exec("COMMIT");
    return true;
  } catch (erro) {
    db.exec("ROLLBACK");
    throw erro;
  }
}

function buscarPixRecarga(referencia) {
  return db.prepare(`
    SELECT * FROM cobrancas_pix_recarga
    WHERE external_reference = ?
  `).get(String(referencia));
}

function vincularPagamentoPixRecarga(referencia, paymentId) {
  const r = db.prepare(`
    UPDATE cobrancas_pix_recarga
    SET payment_id = ?
    WHERE external_reference = ?
      AND status = 'pendente'
      AND (payment_id IS NULL OR payment_id = ?)
  `).run(String(paymentId), String(referencia), String(paymentId));
  return r.changes === 1;
}

function salvarPixRecarga(referencia, qrCode, qrBase64, expiracao) {
  const r = db.prepare(`
    UPDATE cobrancas_pix_recarga
    SET qr_code = ?, qr_code_base64 = ?,
        date_of_expiration = ?, checkout_status = 'criado'
    WHERE external_reference = ?
      AND status = 'pendente'
      AND checkout_status = 'aguardando'
  `).run(
    String(qrCode), String(qrBase64), String(expiracao),
    String(referencia)
  );
  return r.changes === 1;
}

function listarPixRecargaPendentes() {
  return db.prepare(`
    SELECT * FROM cobrancas_pix_recarga
    WHERE status = 'pendente'
      AND checkout_status IN ('aguardando', 'criado')
    ORDER BY id ASC
  `).all();
}

function marcarPixRecargaExpirado(referencia) {
  const r = db.prepare(`
    UPDATE cobrancas_pix_recarga
    SET checkout_status = 'expirado'
    WHERE external_reference = ?
      AND status = 'pendente'
      AND checkout_status IN ('aguardando', 'criado')
  `).run(String(referencia));

  return r.changes === 1;
}

function confirmarPagamentoPixRecarga(paymentId, referencia, valorCentavos) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const cobranca = db.prepare(`
      SELECT * FROM cobrancas_pix_recarga
      WHERE payment_id = ? AND external_reference = ?
    `).get(String(paymentId), String(referencia));

    if (
      !cobranca ||
      cobranca.valor_centavos !== valorCentavos ||
      cobranca.status !== "pendente"
    ) {
      db.exec("ROLLBACK");
      return false;
    }

    const pagamento = db.prepare(`
      UPDATE cobrancas_pix_recarga
      SET status = 'aprovado'
      WHERE id = ? AND status = 'pendente'
    `).run(cobranca.id);

    const pedido = db.prepare(`
      UPDATE pedidos
      SET pagamento_status = 'aprovado',
          status = 'aguardando_recarga'
      WHERE codigo = ? AND pagamento_status = 'pendente'
    `).run(cobranca.pedido_codigo);

    if (pagamento.changes !== 1 || pedido.changes !== 1) {
      throw new Error("Não foi possível confirmar o pedido pago.");
    }

    db.exec("COMMIT");
    return true;
  } catch (erro) {
    db.exec("ROLLBACK");
    throw erro;
  }
}

function listarAvisosPixRecargaPendentes() {
  return db.prepare(`
    SELECT c.external_reference, c.valor_centavos,
           c.pedido_codigo, p.telegram_id, p.operadora,
           p.valor_centavos AS valor_recarga, p.numero
    FROM cobrancas_pix_recarga c
    JOIN pedidos p ON p.codigo = c.pedido_codigo
    WHERE c.status = 'aprovado' AND c.aviso_enviado = 0
    ORDER BY c.id ASC
  `).all();
}

function marcarAvisoPixRecargaEnviado(referencia) {
  const r = db.prepare(`
    UPDATE cobrancas_pix_recarga
    SET aviso_enviado = 1
    WHERE external_reference = ?
      AND status = 'aprovado' AND aviso_enviado = 0
  `).run(String(referencia));
  return r.changes === 1;
}

module.exports.criarPedidoComPixRecarga = criarPedidoComPixRecarga;
module.exports.buscarPixRecarga = buscarPixRecarga;
module.exports.vincularPagamentoPixRecarga = vincularPagamentoPixRecarga;
module.exports.salvarPixRecarga = salvarPixRecarga;
module.exports.listarPixRecargaPendentes = listarPixRecargaPendentes;
module.exports.marcarPixRecargaExpirado = marcarPixRecargaExpirado;
module.exports.confirmarPagamentoPixRecarga = confirmarPagamentoPixRecarga;
module.exports.listarAvisosPixRecargaPendentes = listarAvisosPixRecargaPendentes;
module.exports.marcarAvisoPixRecargaEnviado = marcarAvisoPixRecargaEnviado;
