/**
 * Interactive Telegram inline menu builders.
 *
 * Layout style:
 *   - Bold title with concise context in parentheses
 *   - Short helper line underneath
 *   - Clean 2-column inline keyboard grid with leading emoji + short labels
 */

import { Markup } from "telegraf";
import { BrokerRegistry } from "../../modules/broker/brokerRegistry";
import { escapeHtml, formatBrokerName, formatInr, maskAccountId } from "./messageFormatter";
import type { UserConfigKey } from "../../services/configService";

export const CALLBACKS = {
  MAIN_MENU: "menu:main",
  HOW_IT_WORKS: "menu:help",

  ONB_START: "onb:start",
  ONB_PICK_BROKER: "onb:pick_broker",
  ONB_BROKER_PREFIX: "onb:broker:",
  ONB_BROKER_DHAN: "onb:broker:dhan",
  ONB_BROKER_GROWW: "onb:broker:groww",
  ONB_BROKER_KITE: "onb:broker:kite",
  ONB_BACK_CLIENT_ID: "onb:back:dhan_client_id",
  ONB_BACK_PIN: "onb:back:dhan_pin",
  ONB_BACK_DHAN_TOTP: "onb:back:dhan_totp",
  ONB_BACK_GROWW_KEY: "onb:back:groww_api_key",
  ONB_CONFIRM_TOTP: "onb:confirm_totp",
  ONB_REGEN_TOTP: "onb:regen_totp",
  ONB_RETRY_VERIFY: "onb:retry_verify",
  ONB_CANCEL: "onb:cancel",

  BROKER_INFO: "brk:info",
  BROKER_CHECK: "brk:check",
  BROKER_RENEW_TOKEN: "brk:renew_token",
  BROKER_RECONNECT: "brk:reconnect",
  BROKER_SWITCH_PROMPT: "brk:switch_prompt",
  BROKER_SWITCH_CONFIRM: "brk:switch_confirm",

  TRADE_ENABLE: "trd:enable",
  TRADE_DISABLE: "trd:disable",
  TRADE_STATUS: "trd:status",
  TRADE_ACTIONS: "trd:actions",
  ACT_SCAN: "act:scan",
  ACT_MONITOR: "act:monitor",
  ACT_RECONCILE: "act:reconcile",
  ACT_CLOSED: "act:closed",

  CONFIG_VIEW: "cfg:view",
  CONFIG_EDIT_PREFIX: "cfg:edit:",
  CONFIG_SET_PREFIX: "cfg:set:",
  CONFIG_RESET_PREFIX: "cfg:reset:",
  CONFIG_RESET_ALL_PROMPT: "cfg:reset_all_prompt",
  CONFIG_RESET_ALL_CONFIRM: "cfg:reset_all_confirm",
  CONFIG_CANCEL: "cfg:cancel",

  IP_STATUS: "ip:status",
  IP_SYNC: "ip:sync",
  IP_GUIDE: "ip:guide",
} as const;

export interface RenderedScreen {
  text: string;
  parseMode: "HTML";
  replyMarkup: ReturnType<typeof Markup.inlineKeyboard>["reply_markup"];
}

function screen(text: string, rows: ReturnType<typeof Markup.button.callback>[][]): RenderedScreen {
  return {
    text,
    parseMode: "HTML",
    replyMarkup: Markup.inlineKeyboard(rows).reply_markup,
  };
}

/* ------------------------------------------------------------------ */
/*  Welcome / Main Menu                                                */
/* ------------------------------------------------------------------ */

export function buildWelcomeMenu(): RenderedScreen {
  return screen(
    `<b>Auto-Trading Bot</b> (Setup required)\n\n` +
      `Connect your broker to start automated trading on NSE.`,
    [
      [Markup.button.callback("🔗 Setup Broker", CALLBACKS.ONB_PICK_BROKER)],
      [Markup.button.callback("❓ How It Works", CALLBACKS.HOW_IT_WORKS)],
    ],
  );
}

export function buildHowItWorksScreen(): RenderedScreen {
  return screen(
    `<b>How It Works</b> (3 quick steps)\n\n` +
      `1. Pick your broker (Dhan or Groww).\n` +
      `2. Enter your API/TOTP details — messages are deleted right away and encrypted.\n` +
      `3. We verify your connection before enabling auto-trading.`,
    [
      [Markup.button.callback("🔗 Setup Broker", CALLBACKS.ONB_PICK_BROKER)],
      [Markup.button.callback("← Back", CALLBACKS.MAIN_MENU)],
    ],
  );
}

export function buildMainMenu(user: {
  broker?: string | null;
  trading_enabled: boolean;
}): RenderedScreen {
  const brokerName = escapeHtml(formatBrokerName(user.broker || "dhan"));
  const stateLabel = user.trading_enabled ? "🟢 Active" : "🔴 Paused";
  const toggleBtn = user.trading_enabled
    ? Markup.button.callback("⏸ Pause Trading", CALLBACKS.TRADE_DISABLE)
    : Markup.button.callback("▶ Enable Trading", CALLBACKS.TRADE_ENABLE);
  const ipBtn =
    String(user.broker || "dhan").toLowerCase() === "dhan"
      ? Markup.button.callback("📡 IP Status", CALLBACKS.IP_STATUS)
      : Markup.button.callback("ℹ️ IP Guide", CALLBACKS.IP_GUIDE);

  return screen(
    `<b>Auto-Trading Bot</b> (${brokerName} • ${stateLabel})\n\nChoose an option below.`,
    [
      [toggleBtn, Markup.button.callback("📊 Status", CALLBACKS.TRADE_STATUS)],
      [
        Markup.button.callback("🔌 Broker", CALLBACKS.BROKER_INFO),
        Markup.button.callback("⚙️ Settings", CALLBACKS.CONFIG_VIEW),
      ],
      [ipBtn, Markup.button.callback("🔄 Actions", CALLBACKS.TRADE_ACTIONS)],
    ],
  );
}

/* ------------------------------------------------------------------ */
/*  Onboarding Wizard Screens                                          */
/* ------------------------------------------------------------------ */

export function buildBrokerPickerMenu(options?: { canGoBack?: boolean }): RenderedScreen {
  const registered = BrokerRegistry.registeredBrokers();
  const brokerButtons = registered.map((code) => {
    if (code === "dhan") return Markup.button.callback("⚡ Dhan", CALLBACKS.ONB_BROKER_DHAN);
    if (code === "groww") return Markup.button.callback("🌱 Groww", CALLBACKS.ONB_BROKER_GROWW);
    return Markup.button.callback(formatBrokerName(code), `${CALLBACKS.ONB_BROKER_PREFIX}${code}`);
  });

  const rows: ReturnType<typeof Markup.button.callback>[][] = [];
  if (brokerButtons.length > 0) {
    rows.push(brokerButtons.slice(0, 2));
    for (let i = 2; i < brokerButtons.length; i += 2) {
      rows.push(brokerButtons.slice(i, i + 2));
    }
  }
  rows.push([Markup.button.callback("🚧 Kite (Coming Soon)", CALLBACKS.ONB_BROKER_KITE)]);

  if (options?.canGoBack) {
    rows.push([
      Markup.button.callback("← Back", CALLBACKS.MAIN_MENU),
      Markup.button.callback("✖ Cancel", CALLBACKS.ONB_CANCEL),
    ]);
  } else {
    rows.push([Markup.button.callback("✖ Cancel", CALLBACKS.ONB_CANCEL)]);
  }

  return screen(`<b>Broker Setup</b> (Step 1)\n\nSelect your broker to connect.`, rows);
}

export function buildDhanClientIdPrompt(error?: string): RenderedScreen {
  const errLine = error ? `\n\n⚠️ ${escapeHtml(error)}` : "";
  return screen(
    `<b>Dhan Setup</b> (Step 1 of 4)\n\n` +
      `Send your Dhan Client ID (e.g. <code>1100123456</code>).${errLine}`,
    [
      [
        Markup.button.callback("← Back", CALLBACKS.ONB_PICK_BROKER),
        Markup.button.callback("✖ Cancel", CALLBACKS.ONB_CANCEL),
      ],
    ],
  );
}

export function buildDhanPinPrompt(clientId: string, error?: string): RenderedScreen {
  const errLine = error ? `\n\n⚠️ ${escapeHtml(error)}` : "";
  return screen(
    `<b>Dhan Setup</b> (Step 2 of 4)\n\n` +
      `Client ID saved: <code>${escapeHtml(maskAccountId(clientId))}</code>\n` +
      `Send your Dhan login PIN.\n` +
      `🔒 Your message will be deleted immediately.${errLine}`,
    [
      [
        Markup.button.callback("← Back", CALLBACKS.ONB_BACK_CLIENT_ID),
        Markup.button.callback("✖ Cancel", CALLBACKS.ONB_CANCEL),
      ],
    ],
  );
}

export function buildDhanTotpPrompt(error?: string): RenderedScreen {
  const errLine = error ? `\n\n⚠️ ${escapeHtml(error)}` : "";
  return screen(
    `<b>Dhan Setup</b> (Step 3 of 4)\n\n` +
      `Send your Dhan TOTP secret key (Base32).\n` +
      `🔒 Your message will be deleted immediately.${errLine}`,
    [
      [
        Markup.button.callback("← Back", CALLBACKS.ONB_BACK_PIN),
        Markup.button.callback("✖ Cancel", CALLBACKS.ONB_CANCEL),
      ],
    ],
  );
}

export function buildDhanPortalTotpVerifyScreen(params: {
  code: string;
  secondsRemaining: number;
}): RenderedScreen {
  const expiryHint =
    params.secondsRemaining < 8
      ? `\n⏳ Expiring soon — tap <b>New Code</b> for a fresh 6-digit code.`
      : "";
  return screen(
    `<b>Dhan Setup</b> (Step 4 of 4)\n\n` +
      `Open <b>web.dhan.co</b> → My Profile → Trading APIs → Enable TOTP, and enter this 6-digit code:\n\n` +
      `Code: <code>${escapeHtml(params.code)}</code>  <i>(expires in ${params.secondsRemaining}s)</i>${expiryHint}\n\n` +
      `Tap <b>I've Enabled TOTP</b> once saved in Dhan.\n` +
      `<i>Already enabled in Dhan? Tap the button below right away.</i>`,
    [
      [Markup.button.callback("✅ I've Enabled TOTP", CALLBACKS.ONB_CONFIRM_TOTP)],
      [
        Markup.button.callback("🔄 New Code", CALLBACKS.ONB_REGEN_TOTP),
        Markup.button.callback("← Back", CALLBACKS.ONB_BACK_DHAN_TOTP),
      ],
      [Markup.button.callback("✖ Cancel", CALLBACKS.ONB_CANCEL)],
    ],
  );
}

export function buildGrowwApiKeyPrompt(error?: string): RenderedScreen {
  const errLine = error ? `\n\n⚠️ ${escapeHtml(error)}` : "";
  return screen(
    `<b>Groww Setup</b> (Step 1 of 2)\n\n` +
      `Create a TOTP key at groww.in/trade-api/api-keys, then send your TOTP API Key here.\n` +
      `🔒 Your message will be deleted immediately.${errLine}`,
    [
      [
        Markup.button.callback("← Back", CALLBACKS.ONB_PICK_BROKER),
        Markup.button.callback("✖ Cancel", CALLBACKS.ONB_CANCEL),
      ],
    ],
  );
}

export function buildGrowwTotpPrompt(error?: string): RenderedScreen {
  const errLine = error ? `\n\n⚠️ ${escapeHtml(error)}` : "";
  return screen(
    `<b>Groww Setup</b> (Step 2 of 2)\n\n` +
      `Send your Groww TOTP secret key (Base32).\n` +
      `🔒 Your message will be deleted immediately.${errLine}`,
    [
      [
        Markup.button.callback("← Back", CALLBACKS.ONB_BACK_GROWW_KEY),
        Markup.button.callback("✖ Cancel", CALLBACKS.ONB_CANCEL),
      ],
    ],
  );
}

export function buildVerifyingScreen(broker: string): RenderedScreen {
  const brokerName = escapeHtml(formatBrokerName(broker));
  return {
    text:
      `<b>Connecting to ${brokerName}</b> (Almost done…)\n\n` +
      `Checking your credentials and session token.\n` +
      `Please wait a moment…`,
    parseMode: "HTML",
    replyMarkup: Markup.inlineKeyboard([]).reply_markup,
  };
}

export function buildConnectedScreen(broker: string, extraNote?: string): RenderedScreen {
  const brokerName = escapeHtml(formatBrokerName(broker));
  const noteLine = extraNote ? `\n${extraNote}` : "";
  return screen(
    `<b>Broker Connected</b> (${brokerName} • Ready)\n\n` +
      `✅ Credentials verified and encrypted.\n` +
      `🔒 Your sensitive messages were deleted.${noteLine}\n\n` +
      `Trading is currently paused.`,
    [
      [Markup.button.callback("▶ Enable Trading", CALLBACKS.TRADE_ENABLE)],
      [Markup.button.callback("🏠 Main Menu", CALLBACKS.MAIN_MENU)],
    ],
  );
}

export function buildConnectionErrorScreen(broker: string, reason: string): RenderedScreen {
  const brokerName = escapeHtml(formatBrokerName(broker));
  const isDhan = broker.toLowerCase() === "dhan";
  const replayHint = isDhan
    ? `\n\nIf you just used that code in the Dhan portal, wait a few seconds for the next 30s code and tap <b>Retry Check</b>.`
    : "";
  const firstRow = isDhan
    ? [
        Markup.button.callback("🔁 Retry Check", CALLBACKS.ONB_RETRY_VERIFY),
        Markup.button.callback("🔄 Show Code", CALLBACKS.ONB_REGEN_TOTP),
      ]
    : [
        Markup.button.callback("🔁 Retry Check", CALLBACKS.ONB_RETRY_VERIFY),
        Markup.button.callback("✏️ Re-enter", `${CALLBACKS.ONB_BROKER_PREFIX}${broker}`),
      ];
  const secondRow = isDhan
    ? [
        Markup.button.callback("✏️ Re-enter", `${CALLBACKS.ONB_BROKER_PREFIX}${broker}`),
        Markup.button.callback("✖ Cancel", CALLBACKS.ONB_CANCEL),
      ]
    : [
        Markup.button.callback("🔌 Pick Broker", CALLBACKS.ONB_PICK_BROKER),
        Markup.button.callback("✖ Cancel", CALLBACKS.ONB_CANCEL),
      ];

  return screen(
    `<b>Connection Failed</b> (${brokerName})\n\n` +
      `We couldn't verify your credentials.\n` +
      `Reason: ${escapeHtml(reason)}${replayHint}\n\n` +
      `Nothing was activated yet.`,
    [firstRow, secondRow],
  );
}

/* ------------------------------------------------------------------ */
/*  Broker Details / Switch / Quick Actions                            */
/* ------------------------------------------------------------------ */

export function buildBrokerDetailsScreen(params: {
  broker: string;
  accountId?: string | null;
  tokenValid: boolean;
  tokenHoursLeft?: number;
  autoRenew: boolean;
}): RenderedScreen {
  const brokerName = escapeHtml(formatBrokerName(params.broker));
  const statusTag = params.tokenValid ? "Connected" : "Needs attention";
  const connectionLine = params.tokenValid
    ? `✅ Valid${params.tokenHoursLeft != null ? ` (expires in ${params.tokenHoursLeft}h)` : ""}`
    : "❌ Not connected";

  return screen(
    `<b>Broker Details</b> (${brokerName} • ${statusTag})\n\n` +
      `Account: <code>${escapeHtml(maskAccountId(params.accountId))}</code>\n` +
      `Connection: ${connectionLine}\n` +
      `Auto-renew: ${params.autoRenew ? "✅ Active" : "❌ Not set up"}`,
    [
      [
        Markup.button.callback("✅ Check Now", CALLBACKS.BROKER_CHECK),
        Markup.button.callback("🔄 Renew Token", CALLBACKS.BROKER_RENEW_TOKEN),
      ],
      [
        Markup.button.callback("🔑 Update Creds", CALLBACKS.BROKER_RECONNECT),
        Markup.button.callback("🔁 Switch Broker", CALLBACKS.BROKER_SWITCH_PROMPT),
      ],
      [Markup.button.callback("← Back to Menu", CALLBACKS.MAIN_MENU)],
    ],
  );
}

export function buildSwitchBlockedScreen(params: {
  tradingEnabled: boolean;
  activeTrades: number;
}): RenderedScreen {
  const reasons: string[] = [];
  if (params.tradingEnabled) reasons.push("pause auto-trading");
  if (params.activeTrades > 0) reasons.push(`close your ${params.activeTrades} open trade(s)`);
  const action = reasons.join(" and ");

  const row: ReturnType<typeof Markup.button.callback>[] = [];
  if (params.tradingEnabled) {
    row.push(Markup.button.callback("⏸ Pause Trading", CALLBACKS.TRADE_DISABLE));
  }
  row.push(Markup.button.callback("← Back", CALLBACKS.BROKER_INFO));

  return screen(
    `<b>Can't Switch Broker</b> (Action needed)\n\n` + `Please ${action} before switching brokers.`,
    [row],
  );
}

export function buildSwitchConfirmScreen(currentBroker: string): RenderedScreen {
  const brokerName = escapeHtml(formatBrokerName(currentBroker));
  return screen(
    `<b>Switch Broker</b> (${brokerName})\n\n` +
      `This will clear your saved ${brokerName} credentials and let you connect a new broker.`,
    [
      [
        Markup.button.callback("✅ Yes, Switch", CALLBACKS.BROKER_SWITCH_CONFIRM),
        Markup.button.callback("← Cancel", CALLBACKS.BROKER_INFO),
      ],
    ],
  );
}

export function buildQuickActionsMenu(broker?: string | null): RenderedScreen {
  const brokerName = escapeHtml(formatBrokerName(broker || "dhan"));
  return screen(`<b>Quick Actions</b> (${brokerName})\n\nRun an on-demand check.`, [
    [
      Markup.button.callback("🔎 Scan Signals", CALLBACKS.ACT_SCAN),
      Markup.button.callback("👀 Check Orders", CALLBACKS.ACT_MONITOR),
    ],
    [
      Markup.button.callback("⚖️ Sync Holdings", CALLBACKS.ACT_RECONCILE),
      Markup.button.callback("🧾 Check Exits", CALLBACKS.ACT_CLOSED),
    ],
    [Markup.button.callback("← Back to Menu", CALLBACKS.MAIN_MENU)],
  ]);
}

export interface UserSettingMeta {
  key: UserConfigKey;
  emoji: string;
  label: string;
  shortLabel: string;
  unit: "inr" | "count";
  presets: string[];
  promptHint: string;
}

export const USER_SETTINGS_META: Record<UserConfigKey, UserSettingMeta> = {
  max_trade_capital: {
    key: "max_trade_capital",
    emoji: "💰",
    label: "Max Total Capital",
    shortLabel: "Max Capital",
    unit: "inr",
    presets: ["10000", "25000", "50000"],
    promptHint: "Send a new amount in ₹ (e.g. 25000), or tap a preset below.",
  },
  per_trade_capital: {
    key: "per_trade_capital",
    emoji: "🎯",
    label: "Capital Per Trade",
    shortLabel: "Per Trade",
    unit: "inr",
    presets: ["1000", "2000", "5000"],
    promptHint: "Send a new amount in ₹ (e.g. 3000), or tap a preset below.",
  },
  max_active_trades: {
    key: "max_active_trades",
    emoji: "📊",
    label: "Max Open Trades",
    shortLabel: "Open Trades",
    unit: "count",
    presets: ["3", "5", "10"],
    promptHint: "Send a whole number (e.g. 5), or tap a preset below.",
  },
};

function formatSettingValue(meta: UserSettingMeta, rawValue: string): string {
  if (meta.unit === "inr") {
    const num = Number(rawValue);
    if (!Number.isNaN(num)) {
      return num % 1 === 0 ? `₹${num.toLocaleString("en-IN")}` : formatInr(num);
    }
  }
  return escapeHtml(rawValue);
}

export function buildConfigMenu(params: {
  values: Record<UserConfigKey, string>;
  overrides: Set<string>;
  notice?: string;
}): RenderedScreen {
  const keys = Object.keys(USER_SETTINGS_META) as UserConfigKey[];
  const customCount = keys.filter((k) => params.overrides.has(k)).length;
  const defaultCount = keys.length - customCount;
  const summary =
    customCount > 0 ? `${customCount} custom · ${defaultCount} default` : "All defaults";

  const lines = keys.map((k) => {
    const meta = USER_SETTINGS_META[k];
    const val = formatSettingValue(meta, params.values[k]);
    const tag = params.overrides.has(k) ? " <i>(custom)</i>" : "";
    return `${meta.emoji} <b>${meta.label}:</b> ${val}${tag}`;
  });

  const rows: ReturnType<typeof Markup.button.callback>[][] = [
    [
      Markup.button.callback(
        `${USER_SETTINGS_META.max_trade_capital.emoji} ${USER_SETTINGS_META.max_trade_capital.shortLabel}`,
        `${CALLBACKS.CONFIG_EDIT_PREFIX}max_trade_capital`,
      ),
      Markup.button.callback(
        `${USER_SETTINGS_META.per_trade_capital.emoji} ${USER_SETTINGS_META.per_trade_capital.shortLabel}`,
        `${CALLBACKS.CONFIG_EDIT_PREFIX}per_trade_capital`,
      ),
    ],
    [
      Markup.button.callback(
        `${USER_SETTINGS_META.max_active_trades.emoji} ${USER_SETTINGS_META.max_active_trades.label}`,
        `${CALLBACKS.CONFIG_EDIT_PREFIX}max_active_trades`,
      ),
    ],
  ];

  if (customCount > 0) {
    rows.push([Markup.button.callback("↺ Reset All Defaults", CALLBACKS.CONFIG_RESET_ALL_PROMPT)]);
  }
  rows.push([Markup.button.callback("← Back to Menu", CALLBACKS.MAIN_MENU)]);

  const noticeBlock = params.notice ? `${params.notice}\n\n` : "";

  return screen(
    `${noticeBlock}<b>Your Settings</b> (${summary})\n\n` +
      `Tap a setting below to change it.\n\n` +
      lines.join("\n"),
    rows,
  );
}

export function buildConfigEditScreen(params: {
  key: UserConfigKey;
  currentValue: string;
  defaultValue: string;
  isCustom: boolean;
  error?: string;
}): RenderedScreen {
  const meta = USER_SETTINGS_META[params.key];
  const curStr = formatSettingValue(meta, params.currentValue);
  const defStr = formatSettingValue(meta, params.defaultValue);
  const errLine = params.error ? `\n\n⚠️ ${escapeHtml(params.error)}` : "";

  const presetRow = meta.presets.map((preset) =>
    Markup.button.callback(
      formatSettingValue(meta, preset),
      `${CALLBACKS.CONFIG_SET_PREFIX}${params.key}:${preset}`,
    ),
  );

  const rows: ReturnType<typeof Markup.button.callback>[][] = [presetRow];
  if (params.isCustom) {
    rows.push([
      Markup.button.callback(
        `↺ Reset to Default (${defStr})`,
        `${CALLBACKS.CONFIG_RESET_PREFIX}${params.key}`,
      ),
    ]);
  }
  rows.push([
    Markup.button.callback("← Back", CALLBACKS.CONFIG_VIEW),
    Markup.button.callback("✖ Cancel", CALLBACKS.CONFIG_CANCEL),
  ]);

  return screen(
    `<b>${meta.label}</b> (Current: ${curStr})\n\n` +
      `Default: ${defStr}\n` +
      `${meta.promptHint}${errLine}`,
    rows,
  );
}

export function buildConfigResetAllConfirmScreen(customCount: number): RenderedScreen {
  return screen(
    `<b>Reset All Settings</b> (${customCount} custom)\n\n` +
      `Revert all settings back to default values?`,
    [
      [
        Markup.button.callback("✅ Yes, Reset All", CALLBACKS.CONFIG_RESET_ALL_CONFIRM),
        Markup.button.callback("← Cancel", CALLBACKS.CONFIG_VIEW),
      ],
    ],
  );
}

export function buildBackToMenuMarkup() {
  return Markup.inlineKeyboard([[Markup.button.callback("← Back to Menu", CALLBACKS.MAIN_MENU)]])
    .reply_markup;
}

export function buildGetStartedMarkup() {
  return Markup.inlineKeyboard([[Markup.button.callback("🚀 Get Started", CALLBACKS.ONB_START)]])
    .reply_markup;
}
