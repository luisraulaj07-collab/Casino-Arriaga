const { createClient } = require("@libsql/client");

const usingTurso = Boolean(process.env.TURSO_DATABASE_URL);
const db = createClient({
  url: process.env.TURSO_DATABASE_URL || "file:local.db",
  authToken: process.env.TURSO_AUTH_TOKEN,
});

if (!usingTurso) {
  console.warn(
    "⚠️  ADVERTENCIA: TURSO_DATABASE_URL no está configurada. Los saldos se guardan en el archivo local 'local.db', que se BORRA en cada redeploy o reinicio en Render. Configura TURSO_DATABASE_URL y TURSO_AUTH_TOKEN en el dashboard de Render para que los saldos sobrevivan a los despliegues."
  );
}

// Inicializar tablas en la nube
async function initDb() {
  try {
    await db.execute(`
      CREATE TABLE IF NOT EXISTS users (
        telegram_id INTEGER PRIMARY KEY,
        username TEXT,
        first_name TEXT,
        password_hash TEXT,
        email TEXT,
        balance INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    // Migraciones seguras para bases ya creadas en Turso
    try {
      await db.execute(`ALTER TABLE users ADD COLUMN password_hash TEXT`);
    } catch (e) {}
    try {
      await db.execute(`ALTER TABLE users ADD COLUMN email TEXT`);
    } catch (e) {}

    // Evita nombres de usuario duplicados en registros web (ignora nulos)
    try {
      await db.execute(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_lower
        ON users (LOWER(username))
        WHERE username IS NOT NULL
      `);
    } catch (e) {}

    // Evita correos duplicados en registros web (ignora nulos)
    try {
      await db.execute(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower
        ON users (LOWER(email))
        WHERE email IS NOT NULL
      `);
    } catch (e) {}

    // Sesiones de juego con apuesta ya cobrada. Si el servidor se reinicia
    // a media partida, al arrancar se reembolsa la apuesta (ver
    // refundInterruptedSessions). Una fila por usuario y juego.
    await db.execute(`
      CREATE TABLE IF NOT EXISTS game_sessions (
        telegram_id INTEGER NOT NULL,
        game TEXT NOT NULL,
        bet INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (telegram_id, game)
      );
    `);

    await db.execute(`
      CREATE TABLE IF NOT EXISTS movements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        telegram_id INTEGER NOT NULL,
        game TEXT NOT NULL,
        detail TEXT,
        delta INTEGER NOT NULL,
        balance_after INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    await db.execute(`
      CREATE TABLE IF NOT EXISTS race_bets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        round_id INTEGER NOT NULL,
        telegram_id INTEGER NOT NULL,
        name TEXT,
        horse INTEGER NOT NULL,
        amount INTEGER NOT NULL,
        settled INTEGER NOT NULL DEFAULT 0,
        payout INTEGER NOT NULL DEFAULT 0
      );
    `);

    // Saldo operativo propio de cada colaborador
    await db.execute(`
      CREATE TABLE IF NOT EXISTS staff_wallets (
        staff_key TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        balance INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    await db.execute(`
      INSERT OR IGNORE INTO staff_wallets (staff_key, label, balance)
      VALUES ('staff_1', 'Colaborador 1', 0), ('staff_2', 'Colaborador 2', 0)
    `);

    // Historial de movimientos de colaboradores y recargas del admin
    await db.execute(`
      CREATE TABLE IF NOT EXISTS staff_movements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        staff_key TEXT NOT NULL,
        staff_name TEXT NOT NULL,
        action_type TEXT NOT NULL,
        target_user_id INTEGER,
        amount INTEGER NOT NULL,
        balance_after INTEGER,
        detail TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    // Banco del casino: fondo de la casa, una sola fila (id = 1). Es el
    // control de fondo del admin principal: solo se mueve con sus ajustes
    // manuales (agregar/retirar) y NO bloquea pagos de juegos, apuestas
    // deportivas ni recargas. Arranca en 0.
    await db.execute(`
      CREATE TABLE IF NOT EXISTS house_bank (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        balance INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    await db.execute(`
      INSERT OR IGNORE INTO house_bank (id, balance) VALUES (1, 0)
    `);

    // Apuestas deportivas: eventos creados por el admin con momios
    // dinámicos por pozos (ver deportes.js). pool_draw es NULL en
    // deportes sin empate (americano, básquetbol, box, béisbol).
    await db.execute(`
      CREATE TABLE IF NOT EXISTS sports_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sport TEXT NOT NULL,
        home_team TEXT NOT NULL,
        away_team TEXT NOT NULL,
        starts_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        margin REAL NOT NULL DEFAULT 0.05,
        seed_liquidity REAL NOT NULL DEFAULT 5000,
        pool_home REAL NOT NULL DEFAULT 0,
        pool_draw REAL,
        pool_away REAL NOT NULL DEFAULT 0,
        result TEXT,
        max_bet INTEGER NOT NULL DEFAULT 10000,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    // Apuestas deportivas de jugadores. locked_odd es el momio mostrado
    // al momento de apostar (congelado): el pago es amount × locked_odd.
    await db.execute(`
      CREATE TABLE IF NOT EXISTS sports_bets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        amount INTEGER NOT NULL,
        locked_odd REAL NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    console.log(
      "Tablas inicializadas correctamente en " + (usingTurso ? "Turso." : "la base local (file:local.db).")
    );
  } catch (error) {
    console.error("Error al inicializar la base de datos:", error);
    throw error;
  }
}

async function getOrCreateUser(telegramId, username, firstName) {
  const res = await db.execute({
    sql: "SELECT * FROM users WHERE telegram_id = ?",
    args: [telegramId],
  });
  let row = res.rows[0];

  if (!row) {
    await db.execute({
      sql: "INSERT INTO users (telegram_id, username, first_name, balance) VALUES (?, ?, ?, 0)",
      args: [telegramId, username || null, firstName || null],
    });
    const resNew = await db.execute({
      sql: "SELECT * FROM users WHERE telegram_id = ?",
      args: [telegramId],
    });
    row = resNew.rows[0];
  } else {
    await db.execute({
      sql: "UPDATE users SET username = ?, first_name = ? WHERE telegram_id = ?",
      args: [username || row.username, firstName || row.first_name, telegramId],
    });
    const resUpdated = await db.execute({
      sql: "SELECT * FROM users WHERE telegram_id = ?",
      args: [telegramId],
    });
    row = resUpdated.rows[0] || row;
  }
  return row;
}

async function getUser(telegramId) {
  const res = await db.execute({
    sql: "SELECT * FROM users WHERE telegram_id = ?",
    args: [telegramId],
  });
  return res.rows[0];
}

async function getUserByUsername(username) {
  const clean = String(username || "").trim().toLowerCase();
  if (!clean) return null;
  const res = await db.execute({
    sql: "SELECT * FROM users WHERE LOWER(username) = ? LIMIT 1",
    args: [clean],
  });
  return res.rows[0] || null;
}

async function getUserByEmail(email) {
  const clean = String(email || "").trim().toLowerCase();
  if (!clean) return null;
  const res = await db.execute({
    sql: "SELECT * FROM users WHERE LOWER(email) = ? LIMIT 1",
    args: [clean],
  });
  return res.rows[0] || null;
}

async function createWebUser({ username, passwordHash, email, firstName }) {
  const cleanUsername = String(username || "").trim().toLowerCase();
  const cleanEmail = email ? String(email).trim().toLowerCase() : null;
  const displayName = (firstName || cleanUsername).trim();

  // ID entero positivo único para mantener compatibilidad total con telegram_id en todo el sistema
  let userId = Date.now() * 100 + Math.floor(Math.random() * 100);
  while (await getUser(userId)) {
    userId = Date.now() * 100 + Math.floor(Math.random() * 100);
  }

  await db.execute({
    sql: `
      INSERT INTO users (telegram_id, username, first_name, password_hash, email, balance)
      VALUES (?, ?, ?, ?, ?, 0)
    `,
    args: [userId, cleanUsername, displayName, passwordHash, cleanEmail],
  });

  return await getUser(userId);
}

// Actualiza el hash de contraseña de un usuario (restablecimiento por el
// admin o cambio hecho por el propio jugador). Solo se guarda el hash
// bcrypt, nunca la contraseña en texto plano.
async function updateUserPasswordHash(telegramId, passwordHash) {
  const res = await db.execute({
    sql: "UPDATE users SET password_hash = ? WHERE telegram_id = ?",
    args: [passwordHash, telegramId],
  });
  return res.rowsAffected || 0;
}

async function listUsers() {
  const res = await db.execute(
    "SELECT telegram_id, username, first_name, email, balance, created_at FROM users ORDER BY first_name"
  );
  return res.rows;
}

// Movimiento de saldo ATÓMICO: el UPDATE condicional comprueba el saldo
// suficiente dentro de la propia sentencia, así que dos apuestas
// concurrentes no pueden gastar de más. Si el UPDATE no afecta a ninguna
// fila, se distingue entre "usuario no existe" y "saldo insuficiente".
async function applyDelta(telegramId, delta, game, detail) {
  const numericDelta = Number(delta) || 0;

  const updateRes = await db.execute({
    sql: "UPDATE users SET balance = balance + ? WHERE telegram_id = ? AND balance + ? >= 0",
    args: [numericDelta, telegramId, numericDelta],
  });

  if (!updateRes.rowsAffected) {
    const userRes = await db.execute({
      sql: "SELECT telegram_id FROM users WHERE telegram_id = ?",
      args: [telegramId],
    });
    if (!userRes.rows[0]) throw new Error("Usuario no existe");
    throw new Error("Saldo insuficiente");
  }

  const balanceRes = await db.execute({
    sql: "SELECT balance FROM users WHERE telegram_id = ?",
    args: [telegramId],
  });
  const newBalance = Number(balanceRes.rows[0].balance) || 0;

  // El historial es solo un registro: si falla, el saldo ya quedó correcto.
  try {
    await db.execute({
      sql: "INSERT INTO movements (telegram_id, game, detail, delta, balance_after) VALUES (?, ?, ?, ?, ?)",
      args: [telegramId, game, detail || "", numericDelta, newBalance],
    });
  } catch (e) {
    console.error("No se pudo registrar el movimiento en el historial:", e);
  }

  return newBalance;
}

async function getStaffWallets() {
  await db.execute(`
    INSERT OR IGNORE INTO staff_wallets (staff_key, label, balance)
    VALUES ('staff_1', 'Colaborador 1', 0), ('staff_2', 'Colaborador 2', 0)
  `);
  const res = await db.execute("SELECT staff_key, label, balance, updated_at FROM staff_wallets");
  const wallets = {};
  res.rows.forEach((row) => {
    wallets[row.staff_key] = {
      staff_key: row.staff_key,
      label: row.label,
      balance: Number(row.balance) || 0,
      updated_at: row.updated_at,
    };
  });
  return wallets;
}

async function adjustStaffWallet({ staffKey, staffName, actionType, targetUserId, amount, detail }) {
  const numericAmount = Number(amount) || 0;

  // UPDATE condicional atómico: el saldo nunca baja de cero aunque dos
  // ajustes lleguen al mismo tiempo.
  const updateRes = await db.execute({
    sql: "UPDATE staff_wallets SET balance = balance + ?, updated_at = datetime('now') WHERE staff_key = ? AND balance + ? >= 0",
    args: [numericAmount, staffKey, numericAmount],
  });

  if (!updateRes.rowsAffected) {
    const wallets = await getStaffWallets();
    if (!wallets[staffKey]) throw new Error("Colaborador no encontrado");
    throw new Error("Saldo operativo insuficiente en el colaborador");
  }

  const balanceRes = await db.execute({
    sql: "SELECT balance FROM staff_wallets WHERE staff_key = ?",
    args: [staffKey],
  });
  const nextBalance = Number(balanceRes.rows[0].balance) || 0;

  // El historial es solo un registro: si falla, el saldo ya quedó correcto.
  try {
    await db.execute({
      sql: `
        INSERT INTO staff_movements (staff_key, staff_name, action_type, target_user_id, amount, balance_after, detail)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
      args: [
        staffKey,
        staffName || "Colaborador",
        actionType || "ajuste",
        targetUserId || null,
        numericAmount,
        nextBalance,
        detail || "",
      ],
    });
  } catch (e) {
    console.error("No se pudo registrar el movimiento de colaborador:", e);
  }

  return { balance: nextBalance };
}

async function logAdminMovement({ staffKey, staffName, actionType, targetUserId, amount, detail }) {
  await db.execute({
    sql: `
      INSERT INTO staff_movements (staff_key, staff_name, action_type, target_user_id, amount, balance_after, detail)
      VALUES (?, ?, ?, ?, ?, NULL, ?)
    `,
    args: [
      staffKey || "admin",
      staffName || "Admin",
      actionType || "ajuste",
      targetUserId || null,
      Number(amount) || 0,
      detail || "",
    ],
  });
}

async function listStaffMovements(staffKey, limit = 50) {
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  if (staffKey) {
    const res = await db.execute({
      sql: `
        SELECT id, staff_key, staff_name, action_type, target_user_id, amount, balance_after, detail, created_at
        FROM staff_movements
        WHERE staff_key = ?
        ORDER BY id DESC
        LIMIT ?
      `,
      args: [staffKey, safeLimit],
    });
    return res.rows;
  }

  const res = await db.execute({
    sql: `
      SELECT id, staff_key, staff_name, action_type, target_user_id, amount, balance_after, detail, created_at
      FROM staff_movements
      ORDER BY id DESC
      LIMIT ?
    `,
    args: [safeLimit],
  });
  return res.rows;
}

// ---------- Banco del casino (fondo de la casa) ----------
// Resumen para el panel del admin principal: fondo del banco, total en
// saldos de jugadores, total en saldo operativo de colaboradores, total
// general y últimos movimientos del banco (auditoría en staff_movements
// con action_type bank_add / bank_withdraw).
async function getHouseBankSummary() {
  await db.execute("INSERT OR IGNORE INTO house_bank (id, balance) VALUES (1, 0)");

  const bankRes = await db.execute("SELECT balance FROM house_bank WHERE id = 1");
  const bank = Number(bankRes.rows[0] && bankRes.rows[0].balance) || 0;

  const playersRes = await db.execute(
    "SELECT COALESCE(SUM(balance), 0) AS total FROM users"
  );
  const playersTotal = Number(playersRes.rows[0] && playersRes.rows[0].total) || 0;

  const staffRes = await db.execute(
    "SELECT COALESCE(SUM(balance), 0) AS total FROM staff_wallets"
  );
  const staffTotal = Number(staffRes.rows[0] && staffRes.rows[0].total) || 0;

  const movementsRes = await db.execute({
    sql: `
      SELECT id, staff_key, staff_name, action_type, amount, balance_after, detail, created_at
      FROM staff_movements
      WHERE action_type IN ('bank_add', 'bank_withdraw')
      ORDER BY id DESC
      LIMIT 10
    `,
    args: [],
  });

  return {
    bank: bank,
    playersTotal: playersTotal,
    staffTotal: staffTotal,
    grandTotal: bank + playersTotal + staffTotal,
    movements: movementsRes.rows,
  };
}

// Ajuste manual del banco por el admin principal. amount con signo:
// positivo agrega fondo, negativo retira. UPDATE condicional atómico: el
// banco nunca queda en negativo aunque dos ajustes lleguen al mismo
// tiempo; retirar más de lo disponible se rechaza sin tocar el saldo.
async function adjustHouseBank({ staffName, amount, detail }) {
  const numericAmount = Number(amount) || 0;

  await db.execute("INSERT OR IGNORE INTO house_bank (id, balance) VALUES (1, 0)");

  const updateRes = await db.execute({
    sql: "UPDATE house_bank SET balance = balance + ?, updated_at = datetime('now') WHERE id = 1 AND balance + ? >= 0",
    args: [numericAmount, numericAmount],
  });

  if (!updateRes.rowsAffected) {
    const bankRes = await db.execute("SELECT balance FROM house_bank WHERE id = 1");
    const current = Number(bankRes.rows[0] && bankRes.rows[0].balance) || 0;
    throw new Error(
      "Fondo insuficiente en el banco para retirar $" +
        Math.abs(numericAmount).toLocaleString("es-MX") +
        ". Disponible: $" +
        current.toLocaleString("es-MX") +
        "."
    );
  }

  const balanceRes = await db.execute("SELECT balance FROM house_bank WHERE id = 1");
  const nextBalance = Number(balanceRes.rows[0].balance) || 0;

  // Auditoría: quién, monto con signo, motivo (en detail) y fecha. Si el
  // registro falla, el saldo ya quedó correcto.
  try {
    await db.execute({
      sql: `
        INSERT INTO staff_movements (staff_key, staff_name, action_type, target_user_id, amount, balance_after, detail)
        VALUES ('admin', ?, ?, NULL, ?, ?, ?)
      `,
      args: [
        staffName || "Admin",
        numericAmount > 0 ? "bank_add" : "bank_withdraw",
        numericAmount,
        nextBalance,
        detail || "",
      ],
    });
  } catch (e) {
    console.error("No se pudo registrar el movimiento del banco:", e);
  }

  return { balance: nextBalance };
}

// ---------- Sesiones de juego con apuesta cobrada ----------
// Se crea una fila cuando se descuenta la apuesta y se borra cuando la
// partida se resuelve. Si el servidor se reinicia a media partida, al
// arrancar se reembolsa la apuesta (refundInterruptedSessions).
async function saveGameSession(telegramId, game, bet) {
  await db.execute({
    sql: `INSERT INTO game_sessions (telegram_id, game, bet)
          VALUES (?, ?, ?)
          ON CONFLICT(telegram_id, game) DO UPDATE SET bet = excluded.bet, created_at = datetime('now')`,
    args: [telegramId, game, Number(bet) || 0],
  });
}

async function updateGameSession(telegramId, game, bet) {
  await saveGameSession(telegramId, game, bet);
}

async function deleteGameSession(telegramId, game) {
  await db.execute({
    sql: "DELETE FROM game_sessions WHERE telegram_id = ? AND game = ?",
    args: [telegramId, game],
  });
}

// Reembolsa todas las apuestas de partidas que quedaron sin liquidar
// (por ejemplo, por un reinicio o redeploy del servidor).
async function refundInterruptedSessions() {
  try {
    const res = await db.execute("SELECT * FROM game_sessions");
    for (var i = 0; i < res.rows.length; i++) {
      var s = res.rows[i];
      try {
        await applyDelta(s.telegram_id, Number(s.bet), s.game, "Reembolso: partida interrumpida por reinicio del servidor");
        console.log("Reembolsada apuesta interrumpida de $" + s.bet + " (" + s.game + ") al jugador " + s.telegram_id);
      } catch (e) {
        console.error("No se pudo reembolsar la sesión interrumpida:", s, e);
      }
      await db.execute({
        sql: "DELETE FROM game_sessions WHERE telegram_id = ? AND game = ?",
        args: [s.telegram_id, s.game],
      });
    }
  } catch (e) {
    console.error("Error al reembolsar sesiones interrumpidas:", e);
  }
}

module.exports = {
  initDb,
  getOrCreateUser,
  getUser,
  getUserByUsername,
  getUserByEmail,
  createWebUser,
  updateUserPasswordHash,
  listUsers,
  applyDelta,
  getStaffWallets,
  adjustStaffWallet,
  logAdminMovement,
  listStaffMovements,
  getHouseBankSummary,
  adjustHouseBank,
  saveGameSession,
  updateGameSession,
  deleteGameSession,
  refundInterruptedSessions,
  db,
};
