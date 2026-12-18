// Apuestas deportivas con momios dinámicos por pozos.
//
// Cómo se mueven los momios solos: cada resultado tiene un "pozo". El
// admin crea el evento con momios iniciales, una liquidez semilla L y un
// margen de la casa m. La liquidez se reparte entre los resultados según
// las probabilidades implícitas normalizadas de los momios iniciales
// (p_i = (1/o_i) / Σ(1/o_j), pool_i = L × p_i). El momio mostrado en todo
// momento es odd_i = (1 − m) / (pool_i / pool_total). Cada apuesta suma
// su monto al pozo de su resultado, así que ese momio baja y los demás
// suben sin que nadie toque nada.
//
// El momio se CONGELA al apostar: la apuesta guarda el momio mostrado
// (redondeado a 2 decimales, el que vio el jugador) y el pago potencial
// es monto × momio congelado. Los momios que se sigan moviendo solo
// afectan apuestas nuevas.
//
// Fútbol: 3 resultados (local/empate/visita). Americano, básquetbol, box
// y béisbol: 2 resultados (local/visita). Solo apuestas directas.
const { db } = require('./db');

const SPORTS = {
  futbol: { label: 'Fútbol', draw: true },
  americano: { label: 'Americano', draw: false },
  basquetbol: { label: 'Básquetbol', draw: false },
  box: { label: 'Box', draw: false },
  beisbol: { label: 'Béisbol', draw: false }
};

const OUTCOMES = ['home', 'draw', 'away'];
const POOL_COLUMN = { home: 'pool_home', draw: 'pool_draw', away: 'pool_away' };
const MIN_ODD = 1.01; // un momio nunca paga menos que esto, ni con el pozo lleno

function outcomesFor(sport) {
  return SPORTS[sport] && SPORTS[sport].draw ? OUTCOMES : ['home', 'away'];
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

// Momios mostrados a partir de los pozos actuales del evento.
function currentOdds(event) {
  var outcomes = outcomesFor(event.sport);
  var pools = {};
  var total = 0;
  outcomes.forEach(function (o) {
    pools[o] = Number(event[POOL_COLUMN[o]]) || 0;
    total += pools[o];
  });
  var odds = {};
  outcomes.forEach(function (o) {
    var share = total > 0 ? pools[o] / total : 1 / outcomes.length;
    var odd = share > 0 ? (1 - Number(event.margin)) / share : MIN_ODD;
    odds[o] = Math.max(MIN_ODD, round2(odd));
  });
  return odds;
}

// Reparte la liquidez semilla según los momios iniciales del admin.
function seedPools(initialOdds, outcomes, liquidity) {
  var invSum = 0;
  outcomes.forEach(function (o) { invSum += 1 / initialOdds[o]; });
  var pools = {};
  outcomes.forEach(function (o) {
    pools[o] = liquidity * ((1 / initialOdds[o]) / invSum);
  });
  return pools;
}

function publicEvent(event, now) {
  var outcomes = outcomesFor(event.sport);
  var pools = {};
  outcomes.forEach(function (o) { pools[o] = Number(event[POOL_COLUMN[o]]) || 0; });
  return {
    id: Number(event.id),
    sport: event.sport,
    sportLabel: SPORTS[event.sport] ? SPORTS[event.sport].label : event.sport,
    homeTeam: event.home_team,
    awayTeam: event.away_team,
    startsAt: event.starts_at,
    status: event.status,
    result: event.result || null,
    margin: Number(event.margin),
    maxBet: Number(event.max_bet),
    outcomes: outcomes,
    pools: pools,
    odds: currentOdds(event),
    // Cerrado para apostar: ya inició (aunque siga sin liquidar).
    closed: event.status !== 'open' || now >= Date.parse(event.starts_at)
  };
}

async function getEventRow(executor, eventId) {
  var res = await executor.execute({
    sql: 'SELECT * FROM sports_events WHERE id = ?',
    args: [eventId]
  });
  return res.rows[0] || null;
}

// Movimiento de saldo dentro de una transacción, con el mismo patrón
// atómico condicional de applyDelta (db.js): el UPDATE comprueba el saldo
// suficiente dentro de la propia sentencia.
async function applyDeltaTx(tx, telegramId, delta, game, detail) {
  var numericDelta = Number(delta) || 0;
  var updateRes = await tx.execute({
    sql: 'UPDATE users SET balance = balance + ? WHERE telegram_id = ? AND balance + ? >= 0',
    args: [numericDelta, telegramId, numericDelta]
  });
  if (!updateRes.rowsAffected) {
    var userRes = await tx.execute({
      sql: 'SELECT telegram_id FROM users WHERE telegram_id = ?',
      args: [telegramId]
    });
    if (!userRes.rows[0]) throw new Error('Usuario no existe');
    throw new Error('Saldo insuficiente');
  }
  var balanceRes = await tx.execute({
    sql: 'SELECT balance FROM users WHERE telegram_id = ?',
    args: [telegramId]
  });
  var newBalance = Number(balanceRes.rows[0].balance) || 0;
  await tx.execute({
    sql: 'INSERT INTO movements (telegram_id, game, detail, delta, balance_after) VALUES (?, ?, ?, ?, ?)',
    args: [telegramId, game, detail || '', numericDelta, newBalance]
  });
  return newBalance;
}

// ---------- Admin: crear evento ----------
async function createEvent(input) {
  var sport = String(input.sport || '').trim();
  if (!SPORTS[sport]) return { error: 'Deporte inválido.' };
  var outcomes = outcomesFor(sport);

  var homeTeam = String(input.homeTeam || '').trim();
  var awayTeam = String(input.awayTeam || '').trim();
  if (!homeTeam || !awayTeam) return { error: 'Escribe los dos equipos.' };
  if (homeTeam.length > 60 || awayTeam.length > 60) return { error: 'Nombre de equipo demasiado largo.' };

  var startsAtMs = Date.parse(input.startsAt);
  if (!startsAtMs || isNaN(startsAtMs)) return { error: 'Fecha y hora de inicio inválidas.' };
  if (startsAtMs <= Date.now()) return { error: 'La hora de inicio debe ser en el futuro.' };
  var startsAt = new Date(startsAtMs).toISOString();

  var initialOdds = {};
  for (var i = 0; i < outcomes.length; i++) {
    var o = outcomes[i];
    var odd = Number(input.odds && input.odds[o]);
    if (!odd || isNaN(odd) || odd <= 1 || odd > 1000) {
      return { error: 'Momio inicial inválido para "' + o + '" (debe ser mayor a 1).' };
    }
    initialOdds[o] = odd;
  }

  var liquidity = Number(input.seedLiquidity);
  if (!liquidity || isNaN(liquidity) || liquidity <= 0) liquidity = 3000000000;
  var margin = Number(input.margin);
  if (isNaN(margin) || margin < 0 || margin >= 0.5) margin = 0.05;
  var maxBet = parseInt(input.maxBet, 10);
  if (!maxBet || isNaN(maxBet) || maxBet <= 0) maxBet = 10000;

  var pools = seedPools(initialOdds, outcomes, liquidity);

  var res = await db.execute({
    sql: `INSERT INTO sports_events
            (sport, home_team, away_team, starts_at, status, margin, seed_liquidity,
             pool_home, pool_draw, pool_away, max_bet)
          VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?)`,
    args: [
      sport, homeTeam, awayTeam, startsAt, margin, liquidity,
      pools.home, outcomes.indexOf('draw') !== -1 ? pools.draw : null, pools.away,
      maxBet
    ]
  });

  var event = await getEventRow(db, Number(res.lastInsertRowid));
  return { ok: true, event: publicEvent(event, Date.now()) };
}

// ---------- Admin: lista con pozos, totales y exposición ----------
async function listEventsAdmin() {
  var res = await db.execute('SELECT * FROM sports_events ORDER BY starts_at ASC, id ASC');
  var now = Date.now();
  var events = [];
  for (var i = 0; i < res.rows.length; i++) {
    var event = res.rows[i];
    var pub = publicEvent(event, now);
    var betsRes = await db.execute({
      sql: `SELECT outcome, status, COUNT(*) AS n,
                   COALESCE(SUM(amount), 0) AS staked,
                   COALESCE(SUM(amount * locked_odd), 0) AS potential
            FROM sports_bets WHERE event_id = ? GROUP BY outcome, status`,
      args: [event.id]
    });
    var totals = {};
    pub.outcomes.forEach(function (o) {
      totals[o] = { bets: 0, staked: 0, potentialPayout: 0 };
    });
    var totalStaked = 0;
    betsRes.rows.forEach(function (r) {
      if (!totals[r.outcome]) return;
      // La exposición solo cuenta apuestas pendientes: las ya liquidadas
      // o reembolsadas ya no representan riesgo.
      if (r.status === 'pending') {
        totals[r.outcome].bets += Number(r.n) || 0;
        totals[r.outcome].staked += Number(r.staked) || 0;
        totals[r.outcome].potentialPayout += Number(r.potential) || 0;
        totalStaked += Number(r.staked) || 0;
      }
    });
    pub.totals = totals;
    pub.totalStaked = totalStaked;
    // Neto de la casa si gana cada resultado: todo lo apostado menos lo
    // que habría que pagar a los ganadores de ese resultado.
    pub.exposure = {};
    pub.outcomes.forEach(function (o) {
      pub.exposure[o] = Math.round(totalStaked - totals[o].potentialPayout);
    });
    events.push(pub);
  }
  return { events: events, serverNow: now };
}

// ---------- Jugador: eventos activos + mis apuestas ----------
async function listEventsForPlayer(userId) {
  var now = Date.now();
  // Activos: abiertos (incluye los ya iniciados, que se muestran cerrados
  // en lo que el admin liquida). Los liquidados/anulados ya no se listan.
  var res = await db.execute(
    "SELECT * FROM sports_events WHERE status = 'open' ORDER BY starts_at ASC, id ASC"
  );
  var events = res.rows.map(function (event) { return publicEvent(event, now); });

  var betsRes = await db.execute({
    sql: `SELECT b.*, e.sport, e.home_team, e.away_team, e.starts_at
          FROM sports_bets b JOIN sports_events e ON e.id = b.event_id
          WHERE b.user_id = ? ORDER BY b.id DESC LIMIT 50`,
    args: [userId]
  });
  var myBets = betsRes.rows.map(function (b) {
    return {
      id: Number(b.id),
      eventId: Number(b.event_id),
      sport: b.sport,
      homeTeam: b.home_team,
      awayTeam: b.away_team,
      startsAt: b.starts_at,
      outcome: b.outcome,
      amount: Number(b.amount),
      lockedOdd: Number(b.locked_odd),
      potentialPayout: Math.round(Number(b.amount) * Number(b.locked_odd)),
      status: b.status,
      createdAt: b.created_at
    };
  });

  return { events: events, myBets: myBets, serverNow: now };
}

// ---------- Jugador: colocar apuesta ----------
// Todo en una transacción de escritura: validar evento, congelar momio,
// descontar saldo (atómico condicional), sumar al pozo e insertar la
// apuesta. Si algo falla, no queda ni apuesta ni descuento.
async function placeBet(userId, eventId, outcome, amount) {
  var parsedAmount = parseInt(amount, 10);
  if (!parsedAmount || isNaN(parsedAmount) || parsedAmount <= 0) {
    return { error: 'Ingresa un monto válido mayor a 0.' };
  }
  if (OUTCOMES.indexOf(outcome) === -1) return { error: 'Resultado inválido.' };

  var tx = await db.transaction('write');
  try {
    var event = await getEventRow(tx, eventId);
    if (!event) {
      await tx.rollback();
      return { error: 'El evento no existe.' };
    }
    if (event.status !== 'open') {
      await tx.rollback();
      return { error: 'Este evento ya no acepta apuestas.' };
    }
    if (Date.now() >= Date.parse(event.starts_at)) {
      await tx.rollback();
      return { error: 'Las apuestas ya cerraron: el partido ya inició.' };
    }
    if (outcomesFor(event.sport).indexOf(outcome) === -1) {
      await tx.rollback();
      return { error: 'Ese resultado no aplica para este deporte.' };
    }
    if (parsedAmount > Number(event.max_bet)) {
      await tx.rollback();
      return { error: 'La apuesta máxima en este evento es $' + Number(event.max_bet) + '.' };
    }

    // Momio congelado: el que se muestra en este momento, antes de que
    // esta apuesta entre al pozo y lo mueva.
    var lockedOdd = currentOdds(event)[outcome];

    var balance;
    try {
      balance = await applyDeltaTx(
        tx, userId, -parsedAmount, 'deportes',
        'Apuesta deportiva: ' + event.home_team + ' vs ' + event.away_team +
          ' (' + outcome + ' x' + lockedOdd.toFixed(2) + ')'
      );
    } catch (e) {
      await tx.rollback();
      return { error: e.message };
    }

    await tx.execute({
      sql: 'UPDATE sports_events SET ' + POOL_COLUMN[outcome] + ' = ' + POOL_COLUMN[outcome] + ' + ? WHERE id = ?',
      args: [parsedAmount, event.id]
    });

    var betRes = await tx.execute({
      sql: `INSERT INTO sports_bets (event_id, user_id, outcome, amount, locked_odd, status)
            VALUES (?, ?, ?, ?, ?, 'pending')`,
      args: [event.id, userId, outcome, parsedAmount, lockedOdd]
    });

    var updated = await getEventRow(tx, event.id);
    await tx.commit();

    return {
      ok: true,
      balance: balance,
      bet: {
        id: Number(betRes.lastInsertRowid),
        eventId: Number(event.id),
        outcome: outcome,
        amount: parsedAmount,
        lockedOdd: lockedOdd,
        potentialPayout: Math.round(parsedAmount * lockedOdd),
        status: 'pending'
      },
      event: publicEvent(updated, Date.now())
    };
  } catch (e) {
    try { await tx.rollback(); } catch (ignored) {}
    throw e;
  }
}

// ---------- Admin: liquidar con un resultado ----------
// Idempotente: el UPDATE condicional de estado solo deja pasar a la
// primera liquidación; la segunda no paga nada.
async function settleEvent(eventId, result) {
  if (OUTCOMES.indexOf(result) === -1) return { error: 'Resultado inválido.' };

  var tx = await db.transaction('write');
  try {
    var event = await getEventRow(tx, eventId);
    if (!event) {
      await tx.rollback();
      return { error: 'El evento no existe.' };
    }
    if (outcomesFor(event.sport).indexOf(result) === -1) {
      await tx.rollback();
      return { error: 'Ese resultado no aplica para este deporte.' };
    }

    var flip = await tx.execute({
      sql: "UPDATE sports_events SET status = 'settled', result = ? WHERE id = ? AND status = 'open'",
      args: [result, event.id]
    });
    if (!flip.rowsAffected) {
      await tx.rollback();
      return { error: 'Este evento ya fue liquidado o anulado. No se pagó nada de nuevo.' };
    }

    var betsRes = await tx.execute({
      sql: "SELECT * FROM sports_bets WHERE event_id = ? AND status = 'pending'",
      args: [event.id]
    });

    var paidOut = 0;
    var winners = 0;
    var losers = 0;
    for (var i = 0; i < betsRes.rows.length; i++) {
      var bet = betsRes.rows[i];
      if (bet.outcome === result) {
        var payout = Math.round(Number(bet.amount) * Number(bet.locked_odd));
        await applyDeltaTx(
          tx, Number(bet.user_id), payout, 'deportes',
          'Ganó apuesta deportiva: ' + event.home_team + ' vs ' + event.away_team +
            ' (' + bet.outcome + ' x' + Number(bet.locked_odd).toFixed(2) + ')'
        );
        await tx.execute({
          sql: "UPDATE sports_bets SET status = 'won' WHERE id = ? AND status = 'pending'",
          args: [bet.id]
        });
        paidOut += payout;
        winners++;
      } else {
        await tx.execute({
          sql: "UPDATE sports_bets SET status = 'lost' WHERE id = ? AND status = 'pending'",
          args: [bet.id]
        });
        losers++;
      }
    }

    await tx.commit();
    return { ok: true, result: result, winners: winners, losers: losers, paidOut: paidOut };
  } catch (e) {
    try { await tx.rollback(); } catch (ignored) {}
    throw e;
  }
}

// ---------- Admin: anular evento (reembolso íntegro) ----------
// Idempotente igual que la liquidación.
async function voidEvent(eventId) {
  var tx = await db.transaction('write');
  try {
    var event = await getEventRow(tx, eventId);
    if (!event) {
      await tx.rollback();
      return { error: 'El evento no existe.' };
    }

    var flip = await tx.execute({
      sql: "UPDATE sports_events SET status = 'void' WHERE id = ? AND status = 'open'",
      args: [event.id]
    });
    if (!flip.rowsAffected) {
      await tx.rollback();
      return { error: 'Este evento ya fue liquidado o anulado. No se reembolsó nada de nuevo.' };
    }

    var betsRes = await tx.execute({
      sql: "SELECT * FROM sports_bets WHERE event_id = ? AND status = 'pending'",
      args: [event.id]
    });

    var refunded = 0;
    for (var i = 0; i < betsRes.rows.length; i++) {
      var bet = betsRes.rows[i];
      await applyDeltaTx(
        tx, Number(bet.user_id), Number(bet.amount), 'deportes',
        'Reembolso: evento anulado ' + event.home_team + ' vs ' + event.away_team
      );
      await tx.execute({
        sql: "UPDATE sports_bets SET status = 'refunded' WHERE id = ? AND status = 'pending'",
        args: [bet.id]
      });
      refunded += Number(bet.amount);
    }

    await tx.commit();
    return { ok: true, refundedBets: betsRes.rows.length, refunded: refunded };
  } catch (e) {
    try { await tx.rollback(); } catch (ignored) {}
    throw e;
  }
}

// ---------- Admin principal: apuestas individuales de un evento ----------
// Solo pendientes: son las únicas cancelables. El endpoint que la expone
// es requireOnlyAdmin; el staff ni ve la lista ni el botón.
async function listEventBetsAdmin(eventId) {
  var event = await getEventRow(db, eventId);
  if (!event) return { error: 'El evento no existe.' };
  var res = await db.execute({
    sql: `SELECT b.id, b.user_id, b.outcome, b.amount, b.locked_odd, b.created_at,
                 u.username, u.first_name
          FROM sports_bets b LEFT JOIN users u ON u.telegram_id = b.user_id
          WHERE b.event_id = ? AND b.status = 'pending'
          ORDER BY b.id ASC`,
    args: [event.id]
  });
  return {
    ok: true,
    eventId: Number(event.id),
    closed: event.status !== 'open' || Date.now() >= Date.parse(event.starts_at),
    bets: res.rows.map(function (b) {
      return {
        id: Number(b.id),
        userId: Number(b.user_id),
        username: b.username || null,
        firstName: b.first_name || null,
        outcome: b.outcome,
        amount: Number(b.amount),
        lockedOdd: Number(b.locked_odd),
        potentialPayout: Math.round(Number(b.amount) * Number(b.locked_odd)),
        createdAt: b.created_at
      };
    })
  };
}

// ---------- Admin principal: cancelar UNA apuesta antes del inicio ----------
// Reembolso íntegro al jugador y la apuesta sale del pozo, así los
// momios se recalculan solos con el mecanismo de siempre. Idempotente:
// el UPDATE condicional pending → refunded solo deja pasar a la primera
// cancelación; la segunda no reembolsa nada. Todo en una transacción de
// escritura, incluida la auditoría en staff_movements.
async function cancelBet(betId, adminName) {
  var tx = await db.transaction('write');
  try {
    var betRes = await tx.execute({
      sql: 'SELECT * FROM sports_bets WHERE id = ?',
      args: [betId]
    });
    var bet = betRes.rows[0];
    if (!bet) {
      await tx.rollback();
      return { error: 'La apuesta no existe.' };
    }
    if (bet.status !== 'pending') {
      await tx.rollback();
      return { error: 'Esa apuesta ya no está pendiente (estado: ' + bet.status + '). No se reembolsó nada de nuevo.' };
    }

    var event = await getEventRow(tx, bet.event_id);
    if (!event || event.status !== 'open') {
      await tx.rollback();
      return { error: 'El evento ya fue liquidado o anulado; no se puede cancelar la apuesta.' };
    }
    if (Date.now() >= Date.parse(event.starts_at)) {
      await tx.rollback();
      return { error: 'El partido ya inició; ya no se puede cancelar la apuesta.' };
    }

    var flip = await tx.execute({
      sql: "UPDATE sports_bets SET status = 'refunded' WHERE id = ? AND status = 'pending'",
      args: [bet.id]
    });
    if (!flip.rowsAffected) {
      await tx.rollback();
      return { error: 'Esa apuesta ya fue cancelada. No se reembolsó nada de nuevo.' };
    }

    var amount = Number(bet.amount);
    var balance = await applyDeltaTx(
      tx, Number(bet.user_id), amount, 'deportes',
      'Reembolso: apuesta cancelada por el administrador en ' +
        event.home_team + ' vs ' + event.away_team +
        ' (' + bet.outcome + ' x' + Number(bet.locked_odd).toFixed(2) + ')'
    );

    // Sale del pozo: los momios mostrados se reajustan solos.
    await tx.execute({
      sql: 'UPDATE sports_events SET ' + POOL_COLUMN[bet.outcome] + ' = ' + POOL_COLUMN[bet.outcome] + ' - ? WHERE id = ?',
      args: [amount, event.id]
    });

    var userRes = await tx.execute({
      sql: 'SELECT username FROM users WHERE telegram_id = ?',
      args: [bet.user_id]
    });
    var playerLabel = userRes.rows[0] && userRes.rows[0].username
      ? '@' + userRes.rows[0].username
      : 'jugador ' + bet.user_id;
    await tx.execute({
      sql: `INSERT INTO staff_movements
              (staff_key, staff_name, action_type, target_user_id, amount, balance_after, detail)
            VALUES ('admin', ?, 'sports_bet_cancel', ?, ?, ?, ?)`,
      args: [
        adminName || 'Admin', Number(bet.user_id), amount, balance,
        'Apuesta deportiva cancelada por ' + (adminName || 'Admin') + ': ' + playerLabel +
          ' en ' + event.home_team + ' vs ' + event.away_team +
          ' (' + bet.outcome + ' x' + Number(bet.locked_odd).toFixed(2) + '), reembolso $' + amount
      ]
    });

    await tx.commit();
    return {
      ok: true,
      betId: Number(bet.id),
      eventId: Number(event.id),
      refunded: amount,
      balance: balance
    };
  } catch (e) {
    try { await tx.rollback(); } catch (ignored) {}
    throw e;
  }
}

module.exports = {
  SPORTS: SPORTS,
  createEvent: createEvent,
  listEventsAdmin: listEventsAdmin,
  listEventsForPlayer: listEventsForPlayer,
  placeBet: placeBet,
  settleEvent: settleEvent,
  voidEvent: voidEvent,
  listEventBetsAdmin: listEventBetsAdmin,
  cancelBet: cancelBet,
  _currentOdds: currentOdds,
  _seedPools: seedPools
};
