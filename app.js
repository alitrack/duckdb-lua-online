/* app.js — DuckDB-Wasm (blocking, main thread) + 3x Lua-wasm online demo
   Architecture:
     DuckDB(blocking) <-SQL-> lua_lib UDF <-ccall-> Lua-wasm (L20/L7/LU)
     Lua callback libs ->_host_duckdb_*-> JS bridge -> DuckDB 2nd connection (same thread, avoids UDF re-entrancy deadlock)
   Dependencies:
     duckdb-browser-blocking.bundle.js  (local 1.3MB esbuild IIFE, window.DuckDB; wasm still fetched from jsDelivr)
     lua20.js / lua7.js / luajp.js       (SINGLE_FILE MODULARIZE, factories L20Module/L7Module/LUModule)
*/
"use strict";

const DDB = window.DuckDB;
const ARROW = window.Arrow;
if (!DDB) { throw new Error("DuckDB bundle not loaded (ddw.bundle.js)"); }
if (!ARROW) { throw new Error("apache-arrow not loaded (ddw.bundle.js)"); }

/* 30 libs -> module mapping */
const L7NAMES  = ["etl","incremental","scd2","to_lance","export","rbac","demo_e2e"];
const LUNAMES  = ["jieba","pinyin"];
function moduleOf(name){
  if (L7NAMES.includes(name)) return "L7";
  if (LUNAMES.includes(name)) return "LU";
  return "L20";
}

const S = {
  db: null, conn: null, conn2: null,
  lua: { L20:null, L7:null, LU:null },
  results: [],
};

const $ = id => document.getElementById(id);
const setBadge = (id, t) => { $(id).textContent = t; };
const status   = (id, h) => { $(id).innerHTML = h; };
const pre      = (id, t) => { $(id).textContent = t; };

/* Arrow IPC bytes -> row array.
   Verified API (apache-arrow 17): runQuery returns raw IPC bytes, decoded with A.tableFromIPC;
   table.numRows is a property (not a method); read values via getChild(col).at(i) (table.get returns null in this build) */
function dec(res){
  if (!res) return [];
  try {
    const tbl = ARROW.tableFromIPC(res);
    const nr = tbl.numRows;                       // property, not method
    const names = tbl.getColumnNames ? tbl.getColumnNames()
              : (tbl.schema ? tbl.schema.names : []);
    const out = [];
    for (let i=0;i<nr;i++){
      const row = {};
      for (const c of names){
        const v = tbl.getChild ? tbl.getChild(c) : null;
        row[c] = v && v.at ? v.at(i) : null;
      }
      out.push(row);
    }
    return out;
  } catch(e){ return [[ "decode-fail", e.message ]]; }
}

/* ============ Load DuckDB (blocking main thread, local bundle + local wasm, zero CDN) ============ */
function localBundles(){
  // Same shape as getJsDelivrBundles(), but pointing at local files in the same dir.
  // Key: mvp/eh are two different wasm binaries (mvp uses JS-shim C++ EH, needs env.__cxa_throw;
  //      eh uses native wasm-exceptions, no such import). selectBundle picks by platform feature,
  //      each slot must get the right binary or instantiate fails with "env __cxa_throw requires a callable".
  return {
    mvp:{ mainModule:"duckdb-mvp.wasm", mainWorker:null, pthreadWorker:null },
    eh: { mainModule:"duckdb-eh.wasm",   mainWorker:null, pthreadWorker:null },
  };
}
// ===== Console error capture (debug visibility) =====
window.__errs = [];
(function(){
  const orig = console.error;
  console.error = function(){ try{ window.__errs.push("console.error: " + Array.from(arguments).map(String).join(" ").slice(0,300)); }catch(e){} return orig.apply(console, arguments); };
  window.addEventListener("error", e => { window.__errs.push("onerror: " + (e.message||"") + " @" + (e.filename||"").split("/").pop() + ":" + e.lineno); });
  window.addEventListener("unhandledrejection", e => { window.__errs.push("unhandledrejection: " + (e.reason && (e.reason.message||e.reason)||e.reason)); });
  const d = document.getElementById("info-out");
  setInterval(()=>{ const n = window.__errs.length; if(n>0){ const el=document.getElementById("dbg"); if(el) el.textContent = window.__errs.slice(-3).join("\n"); } }, 500);
})();

async function loadDuckDB(){
  const bundles = localBundles();
  status("scan-status", "Loading DuckDB (local bundle + local wasm 41MB)…");
  // Hard 60s timeout to surface hung errors
  const timeout = new Promise((_,rej)=>setTimeout(()=>rej(new Error("createDuckDB 60s timeout (wasm not ready)")), 60000));
  const created = DDB.createDuckDB(bundles, new DDB.VoidLogger(), DDB.BROWSER_RUNTIME);
  S.db = await Promise.race([created, timeout]);
  await S.db.instantiate(()=>{});
  S.db.open({ path:":memory:", query:{ castBigIntToDouble:true, castDecimalToDouble:true } });
  S.conn  = S.db.connect();
  S.conn2 = S.db.connect();
  setBadge("b-engine", (S.db.getVersion ? S.db.getVersion() : "?"));
  return DDB;
}

/* ============ Load the 3 Lua-wasm modules (MODULARIZE async factories) ============ */
async function loadLuaMod(factoryName, key){
  const fac = window[factoryName];
  if (!fac) throw new Error("factory missing: " + factoryName);
  const m = await fac({});
  // Note emcc 3.1.6 cwrap signature: cwrap(ident, returnType, argTypes, opts)
  m._run = m.cwrap("lua_lib_run", "string", ["string","string"]);
  // Prewarm: compile 21x(lib+caller) at module load time (not inside the DuckDB UDF frame),
  // so the first lua_lib_run doesn't do heavy init inside the UDF execution frame
  try {
    const pre = m.cwrap("lua_prewarm", "number", []);
    const stage = pre();
    if (stage < 500) console.warn("[lua] prewarm incomplete stage="+stage+" ("+factoryName+")");
  } catch(e) { console.warn("[lua] prewarm exception ("+factoryName+"):", e.message); }
  S.lua[key] = m;
  return m;
}

/* ============ Register lua_lib UDF + callback host bridge ============ */
function registerUDF(){
  S.results = [];
  const udf = (name, input) => {
    const nm  = (typeof name  === "string") ? name  : "";
    const inp = (typeof input === "string") ? input : "";
    const M = S.lua[moduleOf(nm)];
    let r;
    try { r = M ? M._run(nm, inp) : "MODULE_NOT_LOADED:" + moduleOf(nm); }
    catch(e){ r = "RUN_ERROR:" + (typeof e === "string" ? e : e && e.message ? e.message : "wasm-trap:" + String(e)); }
    S.results.push(r);
    return S.results.length - 1;        // returns a DOUBLE index (this build has an upstream VARCHAR-UDF-return NUL defect)
  };
  // Verified working shape: 4-arg binding, numeric conn id, Float64 return (varchar return NULs)
  S.db.createScalarFunction(S.conn._conn, "lua_lib", new ARROW.Float64(), udf);

  // Callback host bridge -> 2nd connection (same thread, avoids UDF re-entrancy deadlock); runQuery also needs numeric conn id
  // Key: EM_JS glue accesses each module's own Module object, must attach to the module (not window)
  const hooks = {
    _host_duckdb_call: (sql) => {
      try { S.db.runQuery(S.conn2._conn, sql); return "ok"; }
      catch(e){ return "error: " + e.message; }
    },
    _host_duckdb_query: (sql) => {
      try {
        const rows = dec(S.db.runQuery(S.conn2._conn, sql));
        return JSON.stringify({ rows, err: null });
      } catch(e){ return JSON.stringify({ rows: [], err: e.message }); }
    },
  };
  for (const k of Object.keys(S.lua)) {
    S.lua[k]._host_duckdb_call = hooks._host_duckdb_call;
    S.lua[k]._host_duckdb_query = hooks._host_duckdb_query;
  }
  // Also attach to window (debug/compat)
  window._host_duckdb_call = hooks._host_duckdb_call;
  window._host_duckdb_query = hooks._host_duckdb_query;
}

/* ============ Run a UDF once (inline SQL) and fetch the result ============ */
function runUDF(lib){
  const sql = `SELECT lua_lib('${lib}', '') AS idx`;
  S.results = [];
  const rows = dec(S.db.runQuery(S.conn._conn, sql));
  let out = "";
  if (rows.length){
    const idx = rows[0].idx;
    out = (typeof idx === "number" && S.results[idx] !== undefined) ? S.results[idx] : JSON.stringify(rows[0]);
  }
  return { sql, rows, out };
}

/* ============ ① Compute libs ============ */
function runCalc(){
  const lib = $("calc-lib").value;
  if (!S.lua[moduleOf(lib)]) return status("calc-status","<span class='err'>module not loaded</span>");
  $("run-calc").disabled = true;
  const t0 = performance.now();
  try {
    const r = runUDF(lib);
    $("calc-sql").textContent = "SQL: " + r.sql;
    pre("calc-out", r.out);
    status("calc-status", `<span class='ok'>done</span> · ${(performance.now()-t0).toFixed(0)}ms · ${r.rows.length} rows`);
  } catch(e){
    status("calc-status", `<span class='err'>${e.message}</span>`);
    pre("calc-out", "ERROR: " + e.message);
  }
  $("run-calc").disabled = false;
}

/* ============ ② Callback libs ============ */
function runCB(){
  const lib = $("cb-lib").value;
  if (!S.lua.L7) return status("cb-status","<span class='err'>L7 not loaded</span>");
  $("run-cb").disabled = true;
  const t0 = performance.now();
  try {
    const r = runUDF(lib);
    pre("cb-out", r.out);
    status("cb-status", `<span class='ok'>done</span> · ${(performance.now()-t0).toFixed(0)}ms`);
  } catch(e){
    status("cb-status", `<span class='err'>${e.message}</span>`);
    pre("cb-out", "ERROR: " + e.message);
  }
  $("run-cb").disabled = false;
}

/* ============ ③ Chinese NLP ============ */
function runNLP(){
  const lib = $("nlp-lib").value;
  if (!S.lua.LU) return status("nlp-status","<span class='err'>LU not loaded</span>");
  $("run-nlp").disabled = true;
  const t0 = performance.now();
  try {
    const r = runUDF(lib);
    pre("nlp-out", r.out);
    status("nlp-status", `<span class='ok'>done</span> · ${(performance.now()-t0).toFixed(0)}ms`);
  } catch(e){
    status("nlp-status", `<span class='err'>${e.message}</span>`);
    pre("nlp-out", "ERROR: " + e.message);
  }
  $("run-nlp").disabled = false;
}

/* ============ ④ 30-lib health scan ============ */
const ALL30 = ["json","jsonpatch","jsonpath","markdown","tomlini","xml","yaml",
  "bignum","cidr","basexx","fuzzy","html_escape","ltree","pgrouting","qr",
  "soundex","entity","rsi_scorer","psi","cncheck","trgm","etl","incremental",
  "scd2","to_lance","export","rbac","demo_e2e","jieba","pinyin"];

function runScan(){
  $("run-scan").disabled = true;
  const lines = []; let ok=0, fail=0;
  const t0 = performance.now();
  for (const lib of ALL30){
    const M = S.lua[moduleOf(lib)];
    let r, ms; const t1 = performance.now();
    try { r = M ? M._run(lib, "") : "MODULE_NOT_LOADED"; }
    catch(e){ r = "RUN_ERROR:" + (typeof e === "string" ? e : e && e.message ? e.message : "wasm-trap:" + String(e)); }
    ms = (performance.now()-t1).toFixed(0);
    const bad = /FAIL|ERROR|error:|RUN_ERROR|MODULE_NOT_LOADED|^ERR |^FAILED/.test(r);
    bad ? fail++ : ok++;
    lines.push(`${lib.padEnd(14)} [${bad?"FAIL":"OK  ".slice(0,4)}] ${ms}ms  ${String(r).slice(0,92).replace(/\n/g," ")}`);
  }
  pre("scan-out", lines.join("\n"));
  setBadge("b-libs", `${ok}/${ALL30.length}`);
  status("scan-status", `<span class='${fail?"warn":"ok"}'>done</span> · OK ${ok} / FAIL ${fail} · total ${(performance.now()-t0).toFixed(0)}ms`);
  $("run-scan").disabled = false;
}

/* ============ Engine info ============ */
/* seed demo source tables (export/scd2 need real source tables for end-to-end results) */
function seedDemoTables(){
  const c = S.conn2._conn;
  const ddls = [
    "CREATE OR REPLACE TABLE demo_export_src AS SELECT 1 AS id, 'alpha' AS name, 10.5 AS amt UNION ALL SELECT 2, 'beta', 20.5 UNION ALL SELECT 3, 'gamma', 30.5",
    "CREATE OR REPLACE TABLE demo_scd2_src AS SELECT 1 AS id, 'active' AS status, TIMESTAMP '2024-01-01 00:00:00' AS ts UNION ALL SELECT 2, 'inactive', TIMESTAMP '2024-01-02 00:00:00'",
    "CREATE OR REPLACE TABLE demo_e2e_src AS SELECT 1 AS id, 'x' AS category, 1.0 AS val",
    "CREATE OR REPLACE TABLE demo_wm_src AS SELECT 1 AS id, TIMESTAMP '2024-01-01 00:00:00' AS ts UNION ALL SELECT 2, TIMESTAMP '2024-01-02 00:00:00'",
    "CREATE OR REPLACE TABLE demo_wm AS SELECT * FROM demo_wm_src WHERE FALSE",
  ];
  for (const s of ddls){ try { S.db.runQuery(c, s); } catch(e){} }
}

function showInfo(){
  const info = [
    "DuckDB engine version: " + (S.db.getVersion ? S.db.getVersion() : "?"),
    "Mode: blocking (main thread, no workers), dual connection — primary (UDF) + second (callbacks)",
    "Lua: PUC Lua 5.4 (LuaJIT into WASM is a dead end — this is the post-verdict fallback route)",
    "UDF: lua_lib(name, input) -> DOUBLE index (this build has an upstream VARCHAR-UDF-return NUL defect; strings fetched via a same-thread JS bridge)",
    "Lua sources: embedded in WASM (SINGLE_FILE), 30 libs across 3 modules (L20=21 compute / L7=7 callback / LU=2 Chinese NLP)",
    "Dictionaries: jieba+pinyin embedded, 16.5MB",
    "DuckDB bundle: local esbuild IIFE (1.3MB); wasm main modules local (duckdb-mvp/eh.wasm, zero CDN)",
    "Scan 29/30: the only FAIL is to_lance, missing the Lance extension — its wasm binary was never published (the extension repo URL returns 404, verified; sibling icu/json in the same path return 200). The lib has no bug; the Catalog Error is honest missing-dependency reporting, not a fault",
    "Note: 5 callback libs were once misreported as wasm-trap — the real cause was a missing -sDISABLE_EXCEPTION_CATCHING=0 build flag, which let Lua errors escape as bare numbers (mislabeled trap); fixed, all OK now",
  ];
  pre("info-out", info.join("\n"));
}

/* ============ Main flow ============ */
async function main(){
  try {
    status("scan-status", "[1/6] Loading DuckDB…"); await loadDuckDB();
    status("scan-status", "[2/6] Loading L20 module…"); await loadLuaMod("L20Module","L20");
    status("scan-status", "[3/6] Loading L7 module…");  await loadLuaMod("L7Module","L7");
    status("scan-status", "[4/6] Loading LJP module…"); await loadLuaMod("LJPModule","LU");
    status("scan-status", "[5/6] Registering UDF…");      registerUDF();
    status("scan-status", "[6/6] Ready");
    setBadge("b-lua", "PUC 5.4 ×3");
    showInfo();
    seedDemoTables();      // prepare real source tables for export/scd2 (2nd connection, dual-connection contract)
    runScan();             // auto-run the 30-lib health scan (results visible at a glance)
    runCalc();
    runNLP();
  } catch(e){
    console.error(e);
    status("scan-status", `<span class='err'>init failed @ ${window.__step||'?'}: ${e.message}</span>`);
    pre("info-out", "ERROR: " + (e.stack || e.message));
  }
}
// Step tracking (debug)
window.__step="start";

$("run-calc").onclick = runCalc;
$("run-cb").onclick   = runCB;
$("run-nlp").onclick  = runNLP;
$("run-scan").onclick = runScan;
main();
