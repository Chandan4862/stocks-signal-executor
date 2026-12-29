/**
 * Integration test: recos + user_reco_results schema, migration backfill,
 * and TradeEntryService outcome persistence.
 */

import fs from "fs";
import path from "path";
import { Client } from "pg";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { StateStore } from "../../src/services/stateStore";
import { AuditLogService } from "../../src/services/auditLogService";
import { TradeEntryService } from "../../src/services/tradeEntryService";
import { QuantityResolverService } from "../../src/services/quantityResolverService";
import { TSLService } from "../../src/services/tslService";
import { InstrumentLookupService } from "../../src/services/instrumentLookupService";
import { ConfigService } from "../../src/services/configService";
import {
  cfg,
  TEST_DB,
  MockDhanService,
  createDefaultDhanState,
  createTestDb,
  dropTestDb,
  cleanTables,
} from "./helpers";

describe("recos and user_reco_results Integration", () => {
  let store: StateStore;
  let audit: AuditLogService;
  let tradeEntry: TradeEntryService;
  let qtyResolver: QuantityResolverService;
  let tsl: TSLService;
  let instrumentLookup: InstrumentLookupService;
  let configSvc: ConfigService;

  beforeAll(async () => {
    await createTestDb();

    store = new StateStore(cfg);
    await store.connect();
    audit = new AuditLogService();
    tradeEntry = new TradeEntryService(cfg);
    qtyResolver = new QuantityResolverService();
    configSvc = new ConfigService(store.pg);
    await configSvc.load();
    tsl = new TSLService(configSvc.tsl);
    instrumentLookup = new InstrumentLookupService(store.pg);
  }, 30000);

  afterAll(async () => {
    await store.disconnect();
    await dropTestDb();
  });

  beforeEach(async () => {
    await cleanTables(store);
  });

  it("persists specific skip reason, allows SKIPPED -> PLACED, and preserves PLACED on idempotency re-scan", async () => {
    const dhanState = createDefaultDhanState();
    const dhan = new MockDhanService(dhanState);

    // 1. Seed 10 active trades so maxActiveTrades guard skips signal 9901
    for (let i = 0; i < 10; i++) {
      await store.pg.query(
        `INSERT INTO trades (id, tradingsymbol, symbol, exchange, reco_type, entry_price, quantity, state, security_id, buy_order_id)
         VALUES ($1, $2, $2, 'NSE', 'buy', 100, 1, 'ENTERED', $3, $4)`,
        [9800 + i, `STOCK${i}`, `SEC${i}`, `FO_${i}`],
      );
    }

    const signal = {
      id: 9901,
      sc_symbol: "INFY",
      entry_price: 500,
      target_price_1: 600,
      stoploss_price: 450,
      instrument_type: "cash",
      asset_class: "equity",
      reco_type: "buy",
      cmp: 500,
    };

    await tradeEntry.runBuyAndInitialSl(
      store,
      dhan,
      qtyResolver,
      tsl,
      audit,
      instrumentLookup,
      [signal as any],
      configSvc,
      1,
    );

    let res = await store.pg.query(
      `SELECT user_id, reco_id, outcome, skip_reason FROM user_reco_results WHERE user_id = 1 AND reco_id = 9901`,
    );
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0].outcome).toBe("SKIPPED");
    expect(res.rows[0].skip_reason).toBe("Max active trade limit reached");

    // 2. Free capacity and re-scan — outcome should transition SKIPPED -> PLACED
    await store.pg.query(`DELETE FROM trades WHERE id >= 9800 AND id < 9810`);

    await tradeEntry.runBuyAndInitialSl(
      store,
      dhan,
      qtyResolver,
      tsl,
      audit,
      instrumentLookup,
      [signal as any],
      configSvc,
      1,
    );

    res = await store.pg.query(
      `SELECT user_id, reco_id, outcome, skip_reason FROM user_reco_results WHERE user_id = 1 AND reco_id = 9901`,
    );
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0].outcome).toBe("PLACED");
    expect(res.rows[0].skip_reason).toBeNull();

    // 3. Re-scan again — idempotency guard fires, PLACED must remain preserved
    await tradeEntry.runBuyAndInitialSl(
      store,
      dhan,
      qtyResolver,
      tsl,
      audit,
      instrumentLookup,
      [signal as any],
      configSvc,
      1,
    );

    res = await store.pg.query(
      `SELECT user_id, reco_id, outcome, skip_reason FROM user_reco_results WHERE user_id = 1 AND reco_id = 9901`,
    );
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0].outcome).toBe("PLACED");
    expect(res.rows[0].skip_reason).toBeNull();
  });

  it("migration 014 deduplicates reco_scan_log and prefers PLACED for user_reco_results", async () => {
    const tempDb = `${TEST_DB}_mig014`;
    const admin = new Client({
      host: cfg.postgres.host,
      port: cfg.postgres.port,
      database: "postgres",
      user: cfg.postgres.user,
      password: cfg.postgres.password,
    });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${tempDb}`);
    await admin.query(`CREATE DATABASE ${tempDb}`);

    const client = new Client({
      host: cfg.postgres.host,
      port: cfg.postgres.port,
      database: tempDb,
      user: cfg.postgres.user,
      password: cfg.postgres.password,
    });
    await client.connect();

    try {
      const dbDir = path.resolve(__dirname, "../../db");
      await client.query(fs.readFileSync(path.join(dbDir, "schema.sql"), "utf-8"));
      const migrations = fs.readdirSync(path.join(dbDir, "migrations")).sort();

      for (const m of migrations.filter((f) => !f.startsWith("014_") && !f.startsWith("015_"))) {
        await client.query(fs.readFileSync(path.join(dbDir, "migrations", m), "utf-8"));
      }

      // Seed duplicate rows mimicking broken dedupe after migration 009
      await client.query(
        `INSERT INTO reco_scan_log (reco_id, symbol, outcome, skip_reason, reco, scanned_at, user_id)
         VALUES
           (7001, 'tcs', 'PLACED', NULL, '{"id":7001,"sc_symbol":"TCS","instrument_type":"CASH"}'::jsonb, '2026-12-01T09:20:00Z', 1),
           (7001, 'TCS', 'SKIPPED', 'Already processed (idempotency)', '{"id":7001,"sc_symbol":"TCS","instrument_type":"cash","cmp":4000}'::jsonb, '2026-12-02T09:20:00Z', 1),
           (7002, 'INFY', 'SKIPPED', 'Non-cash instrument', NULL, '2026-12-01T09:20:00Z', 1),
           (7003, 'NIFTY', 'SKIPPED', 'Non-cash instrument', '{"id":7003,"sc_symbol":"NIFTY","instrument_type":"options"}'::jsonb, '2026-12-01T09:20:00Z', 1)`,
      );

      await client.query(
        fs.readFileSync(path.join(dbDir, "migrations/014_decompose-reco-scan-log.sql"), "utf-8"),
      );
      await client.query(
        fs.readFileSync(path.join(dbDir, "migrations/015_recos-instrument-type.sql"), "utf-8"),
      );

      const recos = await client.query(`SELECT * FROM recos ORDER BY reco_id`);
      expect(recos.rows).toHaveLength(3);
      expect(Number(recos.rows[0].reco_id)).toBe(7001);
      expect(recos.rows[0].symbol).toBe("TCS");
      expect(recos.rows[0].instrument_type).toBe("cash");
      expect(recos.rows[0].reco.cmp).toBe(4000);
      expect(new Date(recos.rows[0].first_seen_at).toISOString()).toBe("2026-12-01T09:20:00.000Z");
      expect(new Date(recos.rows[0].last_seen_at).toISOString()).toBe("2026-12-02T09:20:00.000Z");
      expect(recos.rows[1].reco).toBeNull();
      expect(recos.rows[1].instrument_type).toBeNull();
      expect(Number(recos.rows[2].reco_id)).toBe(7003);
      expect(recos.rows[2].instrument_type).toBe("options");

      const results = await client.query(`SELECT * FROM user_reco_results ORDER BY reco_id`);
      expect(results.rows).toHaveLength(3);
      expect(Number(results.rows[0].reco_id)).toBe(7001);
      expect(results.rows[0].outcome).toBe("PLACED");
      expect(results.rows[0].skip_reason).toBeNull();
      expect(Number(results.rows[1].reco_id)).toBe(7002);
      expect(results.rows[1].outcome).toBe("SKIPPED");
      expect(results.rows[1].skip_reason).toBe("Non-cash instrument");
      expect(Number(results.rows[2].reco_id)).toBe(7003);
      expect(results.rows[2].outcome).toBe("SKIPPED");
    } finally {
      await client.end();
      await admin.query(`DROP DATABASE IF EXISTS ${tempDb}`);
      await admin.end();
    }
  });
});
