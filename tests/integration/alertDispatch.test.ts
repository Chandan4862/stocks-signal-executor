/**
 * Integration test: AlertDispatchService, InstrumentPreferenceService,
 * durable reco_id deduplication, daily cap enforcement, concurrency safety,
 * and non-destructive Alerts-Only -> Execution upgrade.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { StateStore } from "../../src/services/stateStore";
import { InstrumentPreferenceService } from "../../src/services/instrumentPreferenceService";
import { AlertDispatchService } from "../../src/services/alertDispatchService";
import { UserRepository } from "../../src/modules/user/userRepository";
import { ConfigService } from "../../src/services/configService";
import { cfg, createTestDb, dropTestDb, cleanTables } from "./helpers";

describe("Alert dispatch, preferences & deduplication Integration", () => {
  let store: StateStore;
  let userRepo: UserRepository;
  let prefService: InstrumentPreferenceService;
  let dispatch: AlertDispatchService;
  let alertUserId: number;

  beforeAll(async () => {
    await createTestDb();
    store = new StateStore(cfg);
    await store.connect();
    userRepo = new UserRepository(store.pool);
    prefService = new InstrumentPreferenceService(store.pool);
    dispatch = new AlertDispatchService(store.pool);
  }, 30000);

  afterAll(async () => {
    await store.disconnect();
    await dropTestDb();
  });

  beforeEach(async () => {
    await cleanTables(store);
    await store.pg.query(`INSERT INTO app_config (key, value) VALUES ('max_daily_alerts', '2')`);

    const existing = await userRepo.findByTelegramChatId("alert_test_user");
    const user =
      existing ??
      (await userRepo.create({
        telegramChatId: "alert_test_user",
        telegramUsername: "alerttester",
        displayName: "Alert Tester",
      }));
    alertUserId = user.id;
    await userRepo.activateAlertsOnly(alertUserId);
    await prefService.seedDefaults(alertUserId, ["cash"]);
  });

  it("discovers dynamic instrument types from recos and filters signals by preference", async () => {
    await store.pg.query(
      `INSERT INTO recos (reco_id, symbol, instrument_type)
       VALUES (1, 'NIFTY', 'futures'), (2, 'GOLD', 'commodity')`,
    );

    const available = await prefService.getAvailableInstrumentTypes();
    expect(available).toEqual(["cash", "options", "commodity", "futures"]);

    const signals = [
      {
        id: 101,
        reco_id: 501,
        sc_symbol: "SBIN",
        instrument_type: "cash",
        entry_price: 500,
        stoploss_price: 480,
      },
      {
        id: 102,
        reco_id: 502,
        sc_symbol: "NIFTY",
        instrument_type: "options",
        entry_price: 150,
        stoploss_price: 130,
      },
    ] as any[];

    const cashOnly = await dispatch.filterEligibleSignals(alertUserId, signals, "2026-12-29");
    expect(cashOnly.map((s) => s.reco_id)).toEqual([501]);

    // Enable options -> both match
    await prefService.toggleInstrument(alertUserId, "options");
    const both = await dispatch.filterEligibleSignals(alertUserId, signals, "2026-12-29");
    expect(both.map((s) => s.reco_id)).toEqual([501, 502]);
  });

  it("guarantees once-per-user reco_id delivery, retry reclaim, and next-day cap eligibility", async () => {
    const day1 = "2026-12-29";
    const day2 = "2026-12-30";

    // Reserve reco 1001
    expect(
      await dispatch.reserveDelivery({
        userId: alertUserId,
        recoId: 1001,
        deliveryDate: day1,
        instrumentType: "cash",
        symbol: "INFY",
      }),
    ).toBe("RESERVED");

    // Duplicate while RESERVED
    expect(
      await dispatch.reserveDelivery({
        userId: alertUserId,
        recoId: 1001,
        deliveryDate: day1,
        instrumentType: "cash",
        symbol: "INFY",
      }),
    ).toBe("DUPLICATE");

    // Mark FAILED -> retry reclaims RESERVED without double-counting
    await dispatch.markFailed(alertUserId, 1001, "transient network");
    expect(await dispatch.getDailyUsage(alertUserId, day1)).toBe(0);
    expect(
      await dispatch.reserveDelivery({
        userId: alertUserId,
        recoId: 1001,
        deliveryDate: day1,
        instrumentType: "cash",
        symbol: "INFY",
      }),
    ).toBe("RESERVED");

    await dispatch.markSent(alertUserId, 1001, 777);

    // Duplicate permanently after SENT (even on a different day!)
    expect(
      await dispatch.reserveDelivery({
        userId: alertUserId,
        recoId: 1001,
        deliveryDate: day2,
        instrumentType: "cash",
        symbol: "INFY",
      }),
    ).toBe("DUPLICATE");

    // Race two concurrent reservations when remaining daily cap = 1 (limit=2, used=1)
    const [r2, r3] = await Promise.all([
      dispatch.reserveDelivery({
        userId: alertUserId,
        recoId: 1002,
        deliveryDate: day1,
        instrumentType: "cash",
        symbol: "TCS",
      }),
      dispatch.reserveDelivery({
        userId: alertUserId,
        recoId: 1003,
        deliveryDate: day1,
        instrumentType: "cash",
        symbol: "WIPRO",
      }),
    ]);

    expect([r2, r3].sort()).toEqual(["LIMIT_REACHED", "RESERVED"]);
    const cappedRecoId = r2 === "LIMIT_REACHED" ? 1002 : 1003;

    // Cap-skipped reco_id was NOT burned -> eligible on next IST day
    expect(
      await dispatch.reserveDelivery({
        userId: alertUserId,
        recoId: cappedRecoId,
        deliveryDate: day2,
        instrumentType: "cash",
        symbol: "RETRY",
      }),
    ).toBe("RESERVED");
  });

  it("supports per-user max_daily_alerts override including 0 (unlimited) and preserves preferences on upgrade", async () => {
    const configSvc = new ConfigService(store.pool);
    await configSvc.setForUser(alertUserId, "max_daily_alerts", "0");
    await configSvc.loadForUser(alertUserId);
    expect(configSvc.maxDailyAlerts).toBe(0);

    // Reserve 3 alerts in a single day (> global default 2)
    for (const recoId of [2001, 2002, 2003]) {
      expect(
        await dispatch.reserveDelivery({
          userId: alertUserId,
          recoId,
          deliveryDate: "2026-12-29",
          instrumentType: "cash",
        }),
      ).toBe("RESERVED");
    }

    // Upgrade to EXECUTION -> preferences, overrides, and delivery history remain intact
    await userRepo.upgradeToExecution(alertUserId);
    const upgraded = await userRepo.findById(alertUserId);
    expect(upgraded?.mode).toBe("EXECUTION");
    expect(upgraded?.alerts_enabled).toBe(true);
    expect(Array.from(await prefService.getUserEnabledInstruments(alertUserId))).toEqual(["cash"]);
    expect(await dispatch.getDailyUsage(alertUserId, "2026-12-29")).toBe(3);
  });
});
