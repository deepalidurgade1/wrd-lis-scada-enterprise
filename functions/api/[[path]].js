export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api/, "") || "/";
  const method = request.method;

  const json = (data, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
      }
    });

  if (method === "OPTIONS") return json({ ok: true }, 204);

  if (!env.DB) {
    return json({ ok: false, message: "D1 binding 'DB' is missing in Cloudflare Pages Settings > Bindings." }, 500);
  }

  const nowStr = () => new Date().toISOString().replace("T", " ").slice(0, 19);
  const todayStr = () => new Date().toISOString().slice(0, 10);

  const getAuthUser = async () => {
    const auth = request.headers.get("Authorization") || "";
    if (!auth.startsWith("Bearer ")) return null;
    const token = auth.slice(7).trim();
    if (!token) return null;
    return await env.DB.prepare(
      "SELECT id, username, display_name, role, assigned_division_id FROM users WHERE id = ?"
    ).bind(token).first();
  };

  try {
    // 1. PUBLIC: GET /api/data
    if (method === "GET" && path === "/data") {
      const [districts, divisions, schemes, stages, pumps, canals, trends, logs] = await Promise.all([
        env.DB.prepare("SELECT * FROM districts ORDER BY name").all(),
        env.DB.prepare("SELECT * FROM divisions ORDER BY name").all(),
        env.DB.prepare("SELECT * FROM schemes ORDER BY name").all(),
        env.DB.prepare("SELECT * FROM stages ORDER BY scheme_id, stage_number").all(),
        env.DB.prepare("SELECT * FROM pumps ORDER BY stage_id, pump_no").all(),
        env.DB.prepare("SELECT * FROM canals ORDER BY scheme_id, canal_name").all(),
        env.DB.prepare("SELECT * FROM trends ORDER BY date DESC LIMIT 300").all(),
        env.DB.prepare("SELECT * FROM logs ORDER BY id DESC LIMIT 150").all()
      ]);

      return json({
        ok: true,
        districts: districts.results || [],
        divisions: divisions.results || [],
        schemes: schemes.results || [],
        stages: stages.results || [],
        pumps: pumps.results || [],
        canals: canals.results || [],
        trends: trends.results || [],
        logs: logs.results || [],
        serverTime: nowStr()
      });
    }

    // 2. PUBLIC: POST /api/login
    if (method === "POST" && path === "/login") {
      const b = await request.json();
      const user = await env.DB.prepare(
        "SELECT id, username, display_name, role, assigned_division_id FROM users WHERE username = ? AND passcode = ?"
      ).bind(String(b.username || "").trim(), String(b.passcode || "").trim()).first();

      if (!user) return json({ ok: false, message: "Invalid username or passcode." }, 401);
      return json({ ok: true, token: user.id, user });
    }

    // AUTH REQUIRED BELOW
    const user = await getAuthUser();
    if (!user) return json({ ok: false, message: "Session expired or unauthorized. Please sign in." }, 401);

    // 3. ADMIN: GET /api/users
    if (method === "GET" && path === "/users") {
      if (user.role !== "ADMIN") return json({ ok: false, message: "Admin access required." }, 403);
      const res = await env.DB.prepare(
        "SELECT id, username, display_name, role, assigned_division_id FROM users ORDER BY username"
      ).all();
      return json({ ok: true, users: res.results || [] });
    }

    // 4. ADMIN: POST /api/users
    if (method === "POST" && path === "/users") {
      if (user.role !== "ADMIN") return json({ ok: false, message: "Admin access required." }, 403);
      const b = await request.json();
      if (!b.username || !b.passcode || !b.display_name) {
        return json({ ok: false, message: "Username, display name, and passcode are required." }, 400);
      }
      const id = "u_" + Date.now();
      await env.DB.prepare(
        "INSERT INTO users (id, username, display_name, passcode, role, assigned_division_id) VALUES (?, ?, ?, ?, ?, ?)"
      ).bind(id, b.username.trim(), b.display_name.trim(), b.passcode.trim(), b.role, b.assigned_division_id || null).run();
      return json({ ok: true, message: "User created successfully." });
    }

    // 5. ADMIN: POST /api/divisions
    if (method === "POST" && path === "/divisions") {
      if (user.role !== "ADMIN") return json({ ok: false, message: "Admin access required." }, 403);
      const b = await request.json();
      if (!b.name || !b.district_id || !b.department) {
        return json({ ok: false, message: "Division name, district, and department are required." }, 400);
      }
      const id = "div_" + Date.now();
      await env.DB.prepare(
        "INSERT INTO divisions (id, district_id, department, name) VALUES (?, ?, ?, ?)"
      ).bind(id, b.district_id, b.department, b.name.trim()).run();
      return json({ ok: true, message: "Division added." });
    }

    // 6. ADMIN: POST /api/schemes
    if (method === "POST" && path === "/schemes") {
      if (user.role !== "ADMIN") return json({ ok: false, message: "Admin access required." }, 403);
      const b = await request.json();
      if (!b.name || !b.district_id) {
        return json({ ok: false, message: "Scheme name and district are required." }, 400);
      }
      const id = "sc_" + Date.now();
      await env.DB.prepare(
        "INSERT INTO schemes (id, district_id, name, mech_division_id, civil_division_id) VALUES (?, ?, ?, ?, ?)"
      ).bind(id, b.district_id, b.name.trim(), b.mech_division_id || null, b.civil_division_id || null).run();
      return json({ ok: true, message: "Scheme created." });
    }

    // 7. ADMIN: POST /api/stages
    if (method === "POST" && path === "/stages") {
      if (user.role !== "ADMIN") return json({ ok: false, message: "Admin access required." }, 403);
      const b = await request.json();
      const stId = "st_" + Date.now();
      const inst = Math.max(1, Number(b.installed_pumps) || 1);
      const des = Number(b.design_discharge_per_pump) || 0;
      const now = nowStr();

      await env.DB.prepare(
        "INSERT INTO stages (id, scheme_id, stage_number, stage_name, pump_house_name, installed_pumps, design_discharge_per_pump, avg_current_discharge_per_pump, last_updated_by, last_updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).bind(stId, b.scheme_id, Number(b.stage_number) || 1, b.stage_name.trim(), (b.pump_house_name || "").trim(), inst, des, des, user.display_name, now).run();

      const stmts = [];
      for (let i = 1; i <= inst; i++) {
        stmts.push(
          env.DB.prepare("INSERT INTO pumps (id, stage_id, pump_no, status) VALUES (?, ?, ?, 'STANDBY')")
            .bind(`${stId}_p${i}`, stId, i)
        );
      }
      if (stmts.length) await env.DB.batch(stmts);
      return json({ ok: true, message: `Stage added with ${inst} pumps.` });
    }

    // 8. ADMIN: POST /api/canals
    if (method === "POST" && path === "/canals") {
      if (user.role !== "ADMIN") return json({ ok: false, message: "Admin access required." }, 403);
      const b = await request.json();
      const id = "can_" + Date.now();
      await env.DB.prepare(
        "INSERT INTO canals (id, scheme_id, civil_division_id, canal_name, design_cumecs, current_cumecs, gauge_m, status, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0, 'CLOSED', ?, ?)"
      ).bind(id, b.scheme_id, b.civil_division_id || null, b.canal_name.trim(), Number(b.design_cumecs) || 0, user.display_name, nowStr()).run();
      return json({ ok: true, message: "Canal added." });
    }

    // 9. MECHANICAL: POST /api/operations/pumps
    if (method === "POST" && path === "/operations/pumps") {
      if (user.role !== "ADMIN" && user.role !== "MECH_DIV_OPERATOR") {
        return json({ ok: false, message: "Mechanical or Admin role required." }, 403);
      }
      const b = await request.json();
      const st = await env.DB.prepare("SELECT * FROM stages WHERE id = ?").bind(b.stageId).first();
      if (!st) return json({ ok: false, message: "Stage not found." }, 404);

      if (user.role === "MECH_DIV_OPERATOR") {
        const sc = await env.DB.prepare("SELECT mech_division_id FROM schemes WHERE id = ?").bind(st.scheme_id).first();
        if (!sc || sc.mech_division_id !== user.assigned_division_id) {
          return json({ ok: false, message: "Access denied: This scheme belongs to another Mechanical Division." }, 403);
        }
      }

      const avg = Number(b.avgCurrentDischargePerPump) || 0;
      const now = nowStr();
      const pumps = Array.isArray(b.pumps) ? b.pumps : [];

      const stmts = pumps.map(p =>
        env.DB.prepare("UPDATE pumps SET status = ? WHERE id = ?").bind(p.status, p.id)
      );
      stmts.push(
        env.DB.prepare("UPDATE stages SET avg_current_discharge_per_pump = ?, last_updated_by = ?, last_updated_at = ? WHERE id = ?")
          .bind(avg, user.display_name, now, b.stageId)
      );
      await env.DB.batch(stmts);

      const runNos = pumps.filter(p => p.status === "RUNNING").map(p => "P" + p.pump_no);
      const totalCumecs = runNos.length * avg;

      await env.DB.prepare(
        "INSERT INTO logs (timestamp, module, unit, details, cumecs, officer, remarks) VALUES (?, 'PUMP_OPS', ?, ?, ?, ?, ?)"
      ).bind(now, st.stage_name, "Running: " + (runNos.join(", ") || "None"), totalCumecs, user.display_name, b.remarks || "").run();

      // Update today's trend if Stage 1
      if (st.stage_number === 1) {
        const td = todayStr();
        const existing = await env.DB.prepare("SELECT id FROM trends WHERE date = ? AND scheme_id = ?").bind(td, st.scheme_id).first();
        if (existing) {
          await env.DB.prepare("UPDATE trends SET pump_cumecs = ? WHERE id = ?").bind(totalCumecs, existing.id).run();
        } else {
          await env.DB.prepare("INSERT INTO trends (date, scheme_id, pump_cumecs, canal_cumecs) VALUES (?, ?, ?, 0)").bind(td, st.scheme_id, totalCumecs).run();
        }
      }

      return json({ ok: true, message: "Pump operation saved successfully." });
    }

    // 10. CIVIL: POST /api/operations/canals
    if (method === "POST" && path === "/operations/canals") {
      if (user.role !== "ADMIN" && user.role !== "CIVIL_DIV_OPERATOR") {
        return json({ ok: false, message: "Civil or Admin role required." }, 403);
      }
      const b = await request.json();
      const entries = Array.isArray(b.entries) ? b.entries : [];
      const now = nowStr();
      const td = todayStr();

      for (const e of entries) {
        const c = await env.DB.prepare("SELECT * FROM canals WHERE id = ?").bind(e.id).first();
        if (!c) continue;
        if (user.role === "CIVIL_DIV_OPERATOR" && c.civil_division_id !== user.assigned_division_id) {
          return json({ ok: false, message: `Access denied for canal: ${c.canal_name}` }, 403);
        }

        const flow = Number(e.current_cumecs) || 0;
        const gauge = Number(e.gauge_m) || 0;

        await env.DB.prepare(
          "UPDATE canals SET current_cumecs = ?, gauge_m = ?, status = ?, updated_by = ?, updated_at = ? WHERE id = ?"
        ).bind(flow, gauge, e.status, user.display_name, now, e.id).run();

        await env.DB.prepare(
          "INSERT INTO logs (timestamp, module, unit, details, cumecs, officer, remarks) VALUES (?, 'CANAL_OPS', ?, ?, ?, ?, ?)"
        ).bind(now, c.canal_name, `${e.status} (Gauge ${gauge}m)`, flow, user.display_name, b.remarks || "").run();

        // Update today's canal trend total for this scheme
        const sumRow = await env.DB.prepare("SELECT SUM(current_cumecs) AS tot FROM canals WHERE scheme_id = ?").bind(c.scheme_id).first();
        const totCanal = Number(sumRow?.tot) || 0;
        const existing = await env.DB.prepare("SELECT id FROM trends WHERE date = ? AND scheme_id = ?").bind(td, c.scheme_id).first();
        if (existing) {
          await env.DB.prepare("UPDATE trends SET canal_cumecs = ? WHERE id = ?").bind(totCanal, existing.id).run();
        } else {
          await env.DB.prepare("INSERT INTO trends (date, scheme_id, pump_cumecs, canal_cumecs) VALUES (?, ?, 0, ?)").bind(td, c.scheme_id, totCanal).run();
        }
      }

      return json({ ok: true, message: "Canal flow data saved successfully." });
    }

    return json({ ok: false, message: "API route not found: " + path }, 404);
  } catch (err) {
    return json({ ok: false, message: err.message || "Internal server error" }, 500);
  }
}
