// ============================================================================
// MAHARASHTRA LIS - ENTERPRISE CLOUDFLARE PAGES FUNCTION (API + D1 BACKEND)
// Features:
// - Row-level isolation (Mechanical & Civil operators never overwrite each other)
// - Optimistic Concurrency Control (version check -> 409 Conflict protection)
// - Idempotency Key deduplication (safe against slow networks & double clicks)
// - Atomic D1 batch transactions (daily_logs + audit_logs written together)
// - Role-Based Access Control (EE_ADMIN, MECH_ENG, CIVIL_ENG)
// - 10-Year Historical Query & Export API
// ============================================================================

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Officer-User, X-Officer-Role, X-Officer-Token",
  "Content-Type": "application/json; charset=utf-8"
};

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: CORS_HEADERS });
}

function getTodayIST() {
  const now = new Date();
  const istOffset = 5.5 * 60 * 60 * 1000;
  const ist = new Date(now.getTime() + istOffset);
  return ist.toISOString().slice(0, 10);
}

// Water Balance Evaluation Logic (Matches Executive Specs)
function evaluateWaterBalance(parentNode, childNodes, maxLossPct = 10) {
  const qIn = Number(parentNode.discharge_cumecs || 0);
  const qOut = Number(
    childNodes.reduce((sum, c) => sum + Number(c.discharge_cumecs || 0), 0).toFixed(2)
  );
  const diff = Number((qIn - qOut).toFixed(2));
  const overTolerance = qIn * 0.02; // 2% measurement tolerance
  const lossPct = qIn > 0 ? Number(((diff / qIn) * 100).toFixed(1)) : 0;
  const anyChildHasStorage = childNodes.some(c => Number(c.has_storage) === 1);

  if (qIn === 0 && qOut === 0) {
    return { status: "OFF", badge: "SYSTEM OFF", color: "gray", message: "No active flow.", diff_cumecs: 0, loss_pct: 0 };
  }

  if (!anyChildHasStorage) {
    if (qOut > qIn + overTolerance) {
      return {
        status: "MISMATCH_HIGH",
        badge: "MISMATCH ERROR",
        color: "red",
        message: `Check Readings: Downstream (${qOut} Cumecs) exceeds upstream (${qIn} Cumecs).`,
        diff_cumecs: diff,
        loss_pct: lossPct
      };
    }
    if (qIn > 0 && lossPct > maxLossPct) {
      return {
        status: "MISMATCH_LOW",
        badge: "CHECK BALANCE",
        color: "orange",
        message: `Check Balance: High unaccounted loss of ${diff} Cumecs (${lossPct}%). Verify gate/canal readings.`,
        diff_cumecs: diff,
        loss_pct: lossPct
      };
    }
    return {
      status: "BALANCED",
      badge: "BALANCED",
      color: "green",
      message: `Tally OK. Transit loss: ${diff} Cumecs (${lossPct}%).`,
      diff_cumecs: diff,
      loss_pct: lossPct
    };
  }

  // Storage Reservoir Available
  if (qOut > qIn) {
    const storageDraw = Number((qOut - qIn).toFixed(2));
    return {
      status: "STORAGE_DRAW",
      badge: "STORAGE DRAW",
      color: "amber",
      message: qIn === 0
        ? `Upstream OFF: Running on Storage Reservoir (+${storageDraw} Cumecs).`
        : `Drawing +${storageDraw} Cumecs from Storage Reservoir.`,
      diff_cumecs: -storageDraw,
      loss_pct: 0
    };
  }

  if (qIn > qOut) {
    return {
      status: "STORAGE_FILLING",
      badge: "STORAGE FILLING",
      color: "blue",
      message: `Storage Filling: +${diff} Cumecs retained in reservoir.`,
      diff_cumecs: diff,
      loss_pct: 0
    };
  }

  return { status: "BALANCED", badge: "BALANCED", color: "green", message: "Inflow equals Outflow.", diff_cumecs: 0, loss_pct: 0 };
}

// Verify officer session token from header
async function verifyOfficer(request, env) {
  const username = request.headers.get("X-Officer-User");
  const token = request.headers.get("X-Officer-Token");
  if (!username || !token) return null;

  const user = await env.DB.prepare(
    "SELECT username, full_name, role, assigned_district, password_hash FROM users WHERE username = ? AND is_active = 1"
  ).bind(username).first();

  if (!user) return null;
  // Simple deterministic token validation (username:password_hash base64)
  const expectedToken = btoa(`${user.username}:${user.password_hash}`);
  if (token !== expectedToken) return null;
  return user;
}

export async function onRequest(context) {
  const { request, env, params } = context;

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const pathParts = params.path || [];
  const route = "/" + pathParts.join("/");
  const url = new URL(request.url);

  // Check if D1 database is bound
  if (!env.DB) {
    return jsonResp({
      ok: false,
      db: "not_bound",
      error: "Cloudflare D1 database binding 'DB' is not configured yet."
    }, 503);
  }

  try {
    // 1. HEALTH CHECK
    if (route === "/health" && request.method === "GET") {
      const check = await env.DB.prepare("SELECT COUNT(*) as cnt FROM schemes").first();
      return jsonResp({
        ok: true,
        db: "connected",
        schemes_count: check ? check.cnt : 0,
        server_date_ist: getTodayIST()
      });
    }

    // 2. OFFICER LOGIN
    if (route === "/login" && request.method === "POST") {
      const body = await request.json();
      const { username, password } = body || {};
      if (!username || !password) {
        return jsonResp({ ok: false, error: "Username and password are required." }, 400);
      }

      const user = await env.DB.prepare(
        "SELECT username, full_name, role, assigned_district, password_hash FROM users WHERE username = ? AND is_active = 1"
      ).bind(username.trim()).first();

      if (!user || user.password_hash !== password) {
        return jsonResp({ ok: false, error: "Invalid credentials." }, 401);
      }

      const token = btoa(`${user.username}:${user.password_hash}`);
      return jsonResp({
        ok: true,
        user: {
          username: user.username,
          full_name: user.full_name,
          role: user.role,
          assigned_district: user.assigned_district,
          token
        }
      });
    }

    // 3. STATE & DISTRICT OVERVIEW (For any selected date, default Today IST)
    if (route === "/overview" && request.method === "GET") {
      const targetDate = url.searchParams.get("date") || getTodayIST();
      const maxLossPct = Number(url.searchParams.get("maxLossPct") || 10);

      const schemesRes = await env.DB.prepare("SELECT * FROM schemes WHERE is_active = 1 ORDER BY district, scheme_name").all();
      const nodesRes = await env.DB.prepare("SELECT * FROM network_nodes ORDER BY scheme_id, sort_order").all();
      const logsRes = await env.DB.prepare("SELECT * FROM daily_logs WHERE log_date = ?").bind(targetDate).all();

      const logMap = {};
      for (const l of (logsRes.results || [])) {
        logMap[l.node_id] = l;
      }

      const nodesByScheme = {};
      for (const n of (nodesRes.results || [])) {
        if (!nodesByScheme[n.scheme_id]) nodesByScheme[n.scheme_id] = [];
        const log = logMap[n.id];
        nodesByScheme[n.scheme_id].push({
          ...n,
          status: log ? log.status : "OFF",
          discharge_cumecs: log ? log.discharge_cumecs : 0,
          pumps_running: log ? log.pumps_running : 0,
          pumps_standby: log ? log.pumps_standby : n.total_pumps,
          pumps_breakdown: log ? log.pumps_breakdown : 0,
          version: log ? log.version : 0,
          updated_by: log ? log.updated_by : null,
          updated_at: log ? log.updated_at : null
        });
      }

      const enrichedSchemes = (schemesRes.results || []).map(s => {
        const sNodes = nodesByScheme[s.id] || [];
        const rootStages = sNodes.filter(n => !n.parent_id);
        const totalLiftDischarge = Number(rootStages.reduce((acc, n) => acc + Number(n.discharge_cumecs || 0), 0).toFixed(2));
        const runningPumps = sNodes.filter(n => n.node_type === "PUMP_STAGE").reduce((acc, n) => acc + Number(n.pumps_running || 0), 0);
        const breakdownPumps = sNodes.filter(n => n.node_type === "PUMP_STAGE").reduce((acc, n) => acc + Number(n.pumps_breakdown || 0), 0);

        let redAlerts = 0;
        let orangeAlerts = 0;
        let storageAlerts = 0;

        for (const parent of sNodes) {
          const children = sNodes.filter(c => c.parent_id === parent.id);
          if (children.length > 0) {
            const evalRes = evaluateWaterBalance(parent, children, maxLossPct);
            if (evalRes.color === "red") redAlerts++;
            else if (evalRes.color === "orange") orangeAlerts++;
            else if (evalRes.color === "amber" || evalRes.color === "blue") storageAlerts++;
          }
        }

        return {
          ...s,
          current_discharge: totalLiftDischarge,
          running_pumps: runningPumps,
          breakdown_pumps: breakdownPumps,
          red_alerts: redAlerts,
          orange_alerts: orangeAlerts,
          storage_alerts: storageAlerts,
          nodes_count: sNodes.length
        };
      });

      return jsonResp({
        ok: true,
        date: targetDate,
        schemes: enrichedSchemes
      });
    }

    // 4. SCHEME DETAIL VIEW (Nodes + Selected Date Readings + 15-Day Trend + Audit Logs)
    if (route.startsWith("/scheme/") && request.method === "GET") {
      const schemeId = pathParts[1];
      const targetDate = url.searchParams.get("date") || getTodayIST();
      const trendDays = Math.min(Number(url.searchParams.get("days") || 15), 30);

      const scheme = await env.DB.prepare("SELECT * FROM schemes WHERE id = ?").bind(schemeId).first();
      if (!scheme) return jsonResp({ ok: false, error: "Scheme not found." }, 404);

      const nodesRes = await env.DB.prepare(
        "SELECT * FROM network_nodes WHERE scheme_id = ? ORDER BY sort_order, id"
      ).bind(schemeId).all();

      // Fetch trend window up to targetDate
      const logsRes = await env.DB.prepare(
        `SELECT * FROM daily_logs
         WHERE scheme_id = ?
           AND log_date <= ?
           AND log_date >= date(?, '-' || ? || ' days')
         ORDER BY log_date ASC`
      ).bind(schemeId, targetDate, targetDate, trendDays).all();

      const auditRes = await env.DB.prepare(
        "SELECT * FROM audit_logs WHERE scheme_id = ? ORDER BY id DESC LIMIT 40"
      ).bind(schemeId).all();

      const currentLogMap = {};
      const trendMap = {};
      for (const l of (logsRes.results || [])) {
        if (l.log_date === targetDate) {
          currentLogMap[l.node_id] = l;
        }
        if (!trendMap[l.node_id]) trendMap[l.node_id] = {};
        trendMap[l.node_id][l.log_date] = {
          date: l.log_date,
          status: l.status,
          discharge: l.discharge_cumecs,
          pumps_running: l.pumps_running
        };
      }

      const nodes = (nodesRes.results || []).map(n => {
        const cur = currentLogMap[n.id];
        return {
          ...n,
          status: cur ? cur.status : "OFF",
          discharge_cumecs: cur ? cur.discharge_cumecs : 0,
          pumps_running: cur ? cur.pumps_running : 0,
          pumps_standby: cur ? cur.pumps_standby : n.total_pumps,
          pumps_breakdown: cur ? cur.pumps_breakdown : 0,
          gate_opening_pct: cur ? cur.gate_opening_pct : 0,
          remarks: cur ? cur.remarks : "",
          version: cur ? cur.version : 0,
          updated_by: cur ? cur.updated_by : null,
          updated_role: cur ? cur.updated_role : null,
          updated_at: cur ? cur.updated_at : null,
          trend_by_date: trendMap[n.id] || {}
        };
      });

      return jsonResp({
        ok: true,
        date: targetDate,
        scheme,
        nodes,
        audit_logs: auditRes.results || []
      });
    }

    // 5. ATOMIC NODE UPDATE (Concurrency-Safe + Idempotent + Role-Protected)
    if (route === "/logs/update" && request.method === "POST") {
      const officer = await verifyOfficer(request, env);
      if (!officer) {
        return jsonResp({ ok: false, error: "Unauthorized. Please login as an officer." }, 401);
      }

      const body = await request.json();
      const {
        request_id,
        node_id,
        log_date,
        discharge_cumecs,
        pumps_running = 0,
        pumps_standby = 0,
        pumps_breakdown = 0,
        gate_opening_pct = 0,
        status,
        remarks = "",
        expected_version = 0,
        has_storage // optional, only EE_ADMIN can update
      } = body || {};

      if (!node_id || !log_date || !request_id) {
        return jsonResp({ ok: false, error: "Missing required fields (request_id, node_id, log_date)." }, 400);
      }

      // 5A. Idempotency check (Prevents duplicate writes on double-clicks / slow networks)
      const existingReq = await env.DB.prepare(
        "SELECT id FROM audit_logs WHERE request_id = ?"
      ).bind(request_id).first();
      if (existingReq) {
        return jsonResp({ ok: true, deduplicated: true, message: "Request already processed safely." });
      }

      // 5B. Fetch node & verify Role Permissions
      const node = await env.DB.prepare("SELECT * FROM network_nodes WHERE id = ?").bind(node_id).first();
      if (!node) return jsonResp({ ok: false, error: "Node not found." }, 404);

      if (officer.role === "MECH_ENG" && node.node_type !== "PUMP_STAGE") {
        return jsonResp({ ok: false, error: "Forbidden: Mechanical Engineers can only update Pump Stages." }, 403);
      }
      if (officer.role === "CIVIL_ENG" && node.node_type === "PUMP_STAGE") {
        return jsonResp({ ok: false, error: "Forbidden: Civil Engineers can only update Canals & Sub-Canals." }, 403);
      }

      // 5C. Optimistic Concurrency Check (Prevents silent overwrite by simultaneous editors)
      const currentLog = await env.DB.prepare(
        "SELECT * FROM daily_logs WHERE node_id = ? AND log_date = ?"
      ).bind(node_id, log_date).first();

      const currentVersion = currentLog ? Number(currentLog.version) : 0;
      if (currentVersion !== Number(expected_version)) {
        return jsonResp({
          ok: false,
          conflict: true,
          error: `Conflict Detected! This node was just updated by ${currentLog.updated_by} at ${currentLog.updated_at}. Please refresh to avoid overwriting their data.`,
          latest_version: currentVersion,
          latest_data: currentLog
        }, 409);
      }

      const qVal = Math.max(0, Number(discharge_cumecs || 0));
      const computedStatus = status || (qVal > 0 ? "ON" : "OFF");
      const nextVersion = currentVersion + 1;
      const oldQ = currentLog ? currentLog.discharge_cumecs : 0;

      const batchStatements = [];

      // Upsert daily_logs atomically
      batchStatements.push(
        env.DB.prepare(
          `INSERT INTO daily_logs
            (scheme_id, node_id, log_date, status, discharge_cumecs, pumps_running, pumps_standby, pumps_breakdown, gate_opening_pct, remarks, version, updated_by, updated_role, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
           ON CONFLICT(node_id, log_date) DO UPDATE SET
            status = excluded.status,
            discharge_cumecs = excluded.discharge_cumecs,
            pumps_running = excluded.pumps_running,
            pumps_standby = excluded.pumps_standby,
            pumps_breakdown = excluded.pumps_breakdown,
            gate_opening_pct = excluded.gate_opening_pct,
            remarks = excluded.remarks,
            version = excluded.version,
            updated_by = excluded.updated_by,
            updated_role = excluded.updated_role,
            updated_at = datetime('now')`
        ).bind(
          node.scheme_id, node.id, log_date, computedStatus, qVal,
          Number(pumps_running), Number(pumps_standby), Number(pumps_breakdown),
          Number(gate_opening_pct), remarks, nextVersion,
          officer.full_name, officer.role
        )
      );

      // Optional: Executive Engineer updating has_storage flag
      if (officer.role === "EE_ADMIN" && (has_storage === 0 || has_storage === 1)) {
        batchStatements.push(
          env.DB.prepare("UPDATE network_nodes SET has_storage = ? WHERE id = ?").bind(has_storage, node.id)
        );
      }

      // Audit Trail Entry
      batchStatements.push(
        env.DB.prepare(
          `INSERT INTO audit_logs
            (request_id, scheme_id, node_id, node_name, log_date, action_type, old_discharge, new_discharge, details, officer_username, officer_name, officer_role)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          request_id, node.scheme_id, node.id, node.node_name, log_date,
          node.node_type === "PUMP_STAGE" ? "UPDATE_MECH" : "UPDATE_CIVIL",
          oldQ, qVal,
          `Status: ${computedStatus}, Pumps Run: ${pumps_running}, Remarks: ${remarks || "-"}`,
          officer.username, officer.full_name, officer.role
        )
      );

      // Execute all atomically in a single transaction
      await env.DB.batch(batchStatements);

      return jsonResp({
        ok: true,
        node_id: node.id,
        log_date,
        new_version: nextVersion,
        message: "Saved atomically to Cloudflare D1."
      });
    }

    // 6. ADD NEW SUB-CANAL NODE (Civil Engineer or Executive Engineer)
    if (route === "/nodes/add" && request.method === "POST") {
      const officer = await verifyOfficer(request, env);
      if (!officer || officer.role === "MECH_ENG") {
        return jsonResp({ ok: false, error: "Only Civil or Executive Engineers can add canal branches." }, 403);
      }

      const body = await request.json();
      const { scheme_id, parent_id, node_name, design_discharge = 2.0 } = body || {};
      if (!scheme_id || !parent_id || !node_name) {
        return jsonResp({ ok: false, error: "Missing scheme_id, parent_id, or node_name." }, 400);
      }

      const newId = `${scheme_id}_sc_${Date.now().toString(36)}`;
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO network_nodes (id, scheme_id, parent_id, node_name, node_type, has_storage, design_discharge, total_pumps, sort_order)
           VALUES (?, ?, ?, ?, 'SUB_CANAL', 0, ?, 0, 99)`
        ).bind(newId, scheme_id, parent_id, node_name.trim(), Number(design_discharge)),
        env.DB.prepare(
          `INSERT INTO audit_logs (request_id, scheme_id, node_id, node_name, log_date, action_type, old_discharge, new_discharge, details, officer_username, officer_name, officer_role)
           VALUES (?, ?, ?, ?, ?, 'ADD_NODE', 0, 0, ?, ?, ?, ?)`
        ).bind(
          `add_${newId}`, scheme_id, newId, node_name.trim(), getTodayIST(),
          `Added new sub-canal under parent ${parent_id} (Design: ${design_discharge} Cumecs)`,
          officer.username, officer.full_name, officer.role
        )
      ]);

      return jsonResp({ ok: true, id: newId });
    }

    // 7. HISTORICAL ARCHIVE EXPORT (6 Months / 1 Year / Custom Date Range up to 10 Years)
    if (route === "/history/export" && request.method === "GET") {
      const fromDate = url.searchParams.get("from");
      const toDate = url.searchParams.get("to") || getTodayIST();
      const schemeId = url.searchParams.get("scheme_id") || "ALL";

      if (!fromDate) {
        return jsonResp({ ok: false, error: "Parameter 'from' (YYYY-MM-DD) is required." }, 400);
      }

      let query = `
        SELECT
          l.log_date,
          s.district,
          s.scheme_name,
          n.node_name,
          n.node_type,
          n.has_storage,
          n.design_discharge,
          l.status,
          l.discharge_cumecs,
          l.pumps_running,
          l.pumps_standby,
          l.pumps_breakdown,
          l.remarks,
          l.updated_by,
          l.updated_at
        FROM daily_logs l
        JOIN network_nodes n ON l.node_id = n.id
        JOIN schemes s ON l.scheme_id = s.id
        WHERE l.log_date >= ? AND l.log_date <= ?
      `;
      const bindings = [fromDate, toDate];

      if (schemeId !== "ALL") {
        query += " AND l.scheme_id = ?";
        bindings.push(schemeId);
      }

      query += " ORDER BY l.log_date DESC, s.district, s.scheme_name, n.sort_order";

      const rows = await env.DB.prepare(query).bind(...bindings).all();

      return jsonResp({
        ok: true,
        from: fromDate,
        to: toDate,
        scheme_id: schemeId,
        count: (rows.results || []).length,
        records: rows.results || []
      });
    }

    return jsonResp({ ok: false, error: `Unknown API route: ${route}` }, 404);

  } catch (err) {
    return jsonResp({
      ok: false,
      error: "Internal Server Error",
      details: err.message
    }, 500);
  }
}
