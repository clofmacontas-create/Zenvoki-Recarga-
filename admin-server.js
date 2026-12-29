const express = require("express");
const session = require("express-session");
const crypto = require("crypto");

const { db } = require("./database");

class SQLiteSessionStore extends session.Store {
  constructor(database) {
    super();
    this.db = database;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS admin_sessions (
        sid TEXT PRIMARY KEY,
        sess TEXT NOT NULL,
        expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires
      ON admin_sessions(expires);
    `);
  }

  get(sid, callback) {
    try {
      const row = this.db.prepare(
        "SELECT sess FROM admin_sessions WHERE sid = ? AND expires > ?"
      ).get(sid, Date.now());

      callback(null, row ? JSON.parse(row.sess) : null);
    } catch (erro) {
      callback(erro);
    }
  }

  set(sid, sess, callback) {
    try {
      const expires = sess.cookie && sess.cookie.expires
        ? new Date(sess.cookie.expires).getTime()
        : Date.now() + 8 * 60 * 60 * 1000;

      this.db.prepare(`
        INSERT OR REPLACE INTO admin_sessions (sid, sess, expires)
        VALUES (?, ?, ?)
      `).run(sid, JSON.stringify(sess), expires);

      this.db.prepare(
        "DELETE FROM admin_sessions WHERE expires <= ?"
      ).run(Date.now());

      callback?.(null);
    } catch (erro) {
      callback?.(erro);
    }
  }

  destroy(sid, callback) {
    try {
      this.db.prepare("DELETE FROM admin_sessions WHERE sid = ?").run(sid);
      callback?.(null);
    } catch (erro) {
      callback?.(erro);
    }
  }

  touch(sid, sess, callback) {
    this.set(sid, sess, callback);
  }
}

function iniciarPainel(bot) {
  const app = express();
  const PORT = Number(process.env.PORT || 8080);
  const SENHA = process.env.ZENVOKI_ADMIN_PASSWORD;
  const SESSION_SECRET = process.env.SESSION_SECRET;
  const CHANNEL_ID = process.env.TELEGRAM_CHANNEL_ID;
  const tentativasLogin = new Map();

  if (!SENHA || !SESSION_SECRET) {
    throw new Error("Configure ZENVOKI_ADMIN_PASSWORD e SESSION_SECRET.");
  }

  app.set("trust proxy", 1);
  app.use(express.json({ limit: "20kb" }));
  app.use(express.urlencoded({ extended: false }));

  app.use(session({
    store: new SQLiteSessionStore(db),
    name: "toprecargas.sid",
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: true,
      sameSite: "strict",
      maxAge: 8 * 60 * 60 * 1000
    }
  }));

  app.use((req, res, next) => {
    if (req.method !== "POST") return next();

    const recebido = String(
      req.body?._csrf || req.get("X-CSRF-Token") || ""
    );
    const esperado = String(req.session?.csrfToken || "");

    if (
      !recebido ||
      !esperado ||
      recebido.length !== esperado.length ||
      !crypto.timingSafeEqual(Buffer.from(recebido), Buffer.from(esperado))
    ) {
      return res.status(403).send("Solicitação de segurança inválida. Atualize a página.");
    }

    next();
  });

  function autenticado(req, res, next) {
    if (req.session && req.session.admin === true) return next();
    return res.status(401).json({ erro: "Faça login novamente." });
  }

  function compararSenha(a, b) {
    const x = Buffer.from(String(a));
    const y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  }

  app.get("/", (req, res) => {
    if (!req.session.csrfToken) {
      req.session.csrfToken = crypto.randomBytes(32).toString("hex");
    }

    const token = req.session.csrfToken;

    if (req.session.admin) {
      return res.send(painelHTML.replaceAll("__CSRF_TOKEN__", token));
    }

    res.send(loginHTML.replaceAll("__CSRF_TOKEN__", token));
  });

  app.post("/login", (req, res) => {
    const ip = req.ip || "desconhecido";
    const agora = Date.now();

    for (const [chave, registro] of tentativasLogin) {
      if (registro.ate <= agora) tentativasLogin.delete(chave);
    }

    let registro = tentativasLogin.get(ip);

    if (registro && registro.ate > agora && registro.total >= 5) {
      return res.status(429).send("Muitas tentativas. Aguarde 15 minutos.");
    }

    const senha = String(req.body.senha || "");

    if (!compararSenha(senha, SENHA)) {
      if (!registro || registro.ate <= agora) {
        registro = { total: 0, ate: agora + 15 * 60 * 1000 };
      }
      registro.total++;
      tentativasLogin.set(ip, registro);
      return res.status(401).send("Senha incorreta. Volte e tente novamente.");
    }

    tentativasLogin.delete(ip);

    req.session.regenerate((erro) => {
      if (erro) return res.status(500).send("Erro ao iniciar sessão.");
      req.session.admin = true;
      req.session.csrfToken = crypto.randomBytes(32).toString("hex");
      res.redirect("/");
    });
  });

  app.post("/logout", autenticado, (req, res) => {
    req.session.destroy(() => res.redirect("/"));
  });

  app.get("/api/dashboard", autenticado, (req, res) => {
    const clientes = db.prepare(
      "SELECT COUNT(*) AS total FROM usuarios"
    ).get().total;

    const pedidos = db.prepare(
      "SELECT COUNT(*) AS total FROM pedidos"
    ).get().total;

    const vendas = db.prepare(`
      SELECT COALESCE(SUM(valor_centavos), 0) AS total
      FROM pedidos WHERE pagamento_status = 'aprovado'
    `).get().total;

    const pendentes = db.prepare(`
      SELECT COUNT(*) AS total FROM pedidos
      WHERE pagamento_status = 'pendente'
    `).get().total;

    res.json({
      clientes,
      pedidos,
      vendas: vendas / 100,
      pendentes
    });
  });

  app.get("/api/clientes", autenticado, (req, res) => {
    const lista = db.prepare(`
      SELECT u.telegram_id, u.nome, u.saldo_centavos, u.criado_em,
      (SELECT COUNT(*) FROM indicacoes i
       WHERE i.indicador_id = u.telegram_id) AS indicacoes
      FROM usuarios u
      ORDER BY u.criado_em DESC LIMIT 200
    `).all();

    res.json(lista);
  });

  app.get("/api/pedidos", autenticado, (req, res) => {
    const lista = db.prepare(`
      SELECT p.codigo, p.telegram_id, u.nome, p.operadora,
             p.valor_centavos, p.numero, p.status,
             p.pagamento_status, p.criado_em
      FROM pedidos p
      LEFT JOIN usuarios u ON u.telegram_id = p.telegram_id
      ORDER BY p.id DESC LIMIT 200
    `).all();

    res.json(lista);
  });

  app.post("/api/avisos", autenticado, async (req, res) => {
    const mensagem = String(req.body.mensagem || "").trim();
    const confirmar = req.body.confirmar === true;

    if (!mensagem || mensagem.length > 4000) {
      return res.status(400).json({
        erro: "A mensagem deve ter entre 1 e 4000 caracteres."
      });
    }

    if (!confirmar) {
      return res.status(400).json({
        erro: "É necessária confirmação para enviar."
      });
    }

    if (!CHANNEL_ID) {
      return res.status(500).json({
        erro: "TELEGRAM_CHANNEL_ID não está configurado."
      });
    }

    const usuarios = db.prepare(
      "SELECT telegram_id FROM usuarios"
    ).all();

    let enviados = 0;
    let falhas = 0;

    for (const usuario of usuarios) {
      try {
        await bot.sendMessage(String(usuario.telegram_id), mensagem);
        enviados++;
      } catch (erro) {
        falhas++;
      }
      await new Promise(resolve => setTimeout(resolve, 40));
    }

    let canalPublicado = false;

    try {
      await bot.sendMessage(CHANNEL_ID, mensagem);
      canalPublicado = true;
    } catch (erro) {
      console.error("Erro ao publicar no canal:", erro.message);
    }

    res.json({
      total: usuarios.length,
      enviados,
      falhas,
      canalPublicado
    });
  });

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`🖥️ Painel TOP RECARGAS ativo na porta ${PORT}`);
  });
}

const loginHTML = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>TOP RECARGAS | ADM</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#090d0b;color:#eee;font-family:Arial,sans-serif;display:grid;place-items:center;min-height:100vh;padding:20px}
main{width:100%;max-width:390px;background:#121a15;border:1px solid #26382c;border-radius:18px;padding:30px}
h1{color:#65e68a;text-align:center;font-size:25px}p{text-align:center;color:#9aa99e}
input,button{width:100%;padding:14px;border-radius:10px;margin-top:14px;font-size:16px}
input{background:#090d0b;border:1px solid #34483a;color:white}
button{background:#35c968;border:0;color:#07120a;font-weight:bold}
</style>
</head>
<body><main>
<h1>TOP RECARGAS</h1><p>Painel administrativo</p>
<form method="POST" action="/login">
<input type="hidden" name="_csrf" value="__CSRF_TOKEN__">
<input type="password" name="senha" placeholder="Senha do administrador" required>
<button type="submit">ENTRAR NO PAINEL</button>
</form>
</main></body></html>`;

const painelHTML = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>TOP RECARGAS | Painel ADM</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#090d0b;color:#edf4ef;font-family:Arial,sans-serif}
header{padding:20px;background:#111a14;border-bottom:1px solid #26382c;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap}
h1{font-size:21px;color:#65e68a;margin:0}button{cursor:pointer;border:0;border-radius:9px;padding:11px 15px;font-weight:bold;background:#35c968;color:#07120a}
main{max-width:1100px;margin:auto;padding:20px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px}
.card,section{background:#121a15;border:1px solid #26382c;border-radius:13px;padding:18px;margin-bottom:15px}
.card span{color:#9aaba0;font-size:13px}.card strong{display:block;font-size:26px;margin-top:9px;color:#65e68a}
h2{font-size:18px;margin-top:0}textarea{width:100%;min-height:130px;background:#090d0b;color:white;border:1px solid #34483a;border-radius:10px;padding:13px;font:inherit}
.actions{display:flex;gap:10px;flex-wrap:wrap;margin-top:12px}
.secondary{background:#27372c;color:#e8f2ea}
pre{white-space:pre-wrap;overflow-wrap:anywhere;color:#c7d5cb}
#resultado{margin-top:12px;color:#65e68a}
@media(max-width:500px){main{padding:12px}.card{padding:14px}}
</style>
</head>
<body>
<header><h1>TOP RECARGAS · ADM</h1>
<form method="POST" action="/logout">
<input type="hidden" name="_csrf" value="__CSRF_TOKEN__">
<button class="secondary">SAIR</button></form></header>
<main>
<div class="cards">
<div class="card"><span>CLIENTES CADASTRADOS</span><strong id="clientes">—</strong></div>
<div class="card"><span>TOTAL DE PEDIDOS</span><strong id="pedidos">—</strong></div>
<div class="card"><span>VENDAS COM PAGAMENTO APROVADO</span><strong id="vendas">—</strong></div>
<div class="card"><span>PEDIDOS AGUARDANDO PAGAMENTO</span><strong id="pendentes">—</strong></div>
</div>
<section><h2>Central de avisos</h2>
<p>O aviso será enviado no privado dos clientes cadastrados e também publicado no canal.</p>
<textarea id="mensagem" maxlength="4000" placeholder="Escreva o aviso para seus clientes..."></textarea>
<div class="actions"><button onclick="enviarAviso()">REVISAR E ENVIAR AVISO</button></div>
<div id="resultado"></div></section>
<section><h2>Clientes recentes</h2><div id="listaClientes">Carregando...</div></section>
<section><h2>Pedidos recentes</h2><div id="listaPedidos">Carregando...</div></section>
</main>
<script>
const csrfToken="__CSRF_TOKEN__";
const brl=v=>Number(v||0).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function api(url){const r=await fetch(url);if(r.status===401){location.href='/';throw Error('Sessão encerrada')}if(!r.ok)throw Error('Falha ao carregar dados');return r.json()}
async function carregar(){
try{
const d=await api('/api/dashboard');
clientes.textContent=d.clientes;pedidos.textContent=d.pedidos;
vendas.textContent=brl(d.vendas);pendentes.textContent=d.pendentes;
const c=await api('/api/clientes');
listaClientes.innerHTML=c.map(x=>'<pre>'+esc(x.nome||'Cliente')+' · ID '+esc(x.telegram_id)+' · Saldo '+brl(x.saldo_centavos/100)+' · Indicações '+x.indicacoes+'</pre>').join('')||'Nenhum cliente cadastrado.';
const p=await api('/api/pedidos');
listaPedidos.innerHTML=p.map(x=>'<pre>'+esc(x.codigo)+' · '+esc(x.operadora)+' · '+brl(x.valor_centavos/100)+' · '+esc(x.status)+' · Pagamento: '+esc(x.pagamento_status)+'</pre>').join('')||'Nenhum pedido cadastrado.';
}catch(e){resultado.textContent=e.message}
}
async function enviarAviso(){
const mensagem=document.getElementById('mensagem').value.trim();
if(!mensagem)return alert('Escreva uma mensagem primeiro.');
if(!confirm('Confirma o envio para os clientes e a publicação no canal?'))return;
const r=await fetch('/api/avisos',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrfToken},body:JSON.stringify({mensagem,confirmar:true})});
const d=await r.json();
if(!r.ok){resultado.textContent=d.erro||'Erro no envio';return}
resultado.textContent='Concluído: '+d.enviados+' enviados, '+d.falhas+' falhas. Canal publicado: '+(d.canalPublicado?'sim':'não')+'.';
}
carregar();
</script>
</body></html>`;

module.exports = { iniciarPainel };
