/* @local/tool-ledger-guard — 设置页客户端半侧（v3.6.0）。
 *
 * 手写、免构建、零新增运行时依赖的 DSH client 模块：lazy-CJS factory 格式
 * （注册进 window.__ModuleLoader__，页面按需物化），React 取自 DSH 共享模块
 * 表，不打包副本；配置读写只走 ctx.configForms（设置服务共享镜像，宿主
 * 校验完整 Config、volatile 字段热提交），不依赖 DSH 私有源码路径。
 *
 * 职责只有展示与提交：读当前 profile 的 volatile 字段、渲染 5 组控件、
 * 把编辑写回设置层；依赖关系（TURN_END off ⇒ 续走不可用）与环境变量启动级
 * 优先（envLockV3 / envV3Mode / envLockDisable，由挂载行的启动表达式维护）
 * 如实呈现，
 * 运行时联动仍由插件主逻辑强制。纯函数（deriveGroups 等）单独导出供离线
 * 测试驱动，不依赖 DOM。
 */
window.__ModuleLoader__.load({ id: "@local/tool-ledger-guard", factory: (require) => {
var module = { exports: {} }; var exports = module.exports;
Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
const react = require("react");

const NS = "tool-ledger-guard";
const SECTION_SLOT = "settings.section";
const SECTION_ORDER = 70;
const SECTION_LABEL = "Tool Ledger Guard";
const V3_MODES = ["off", "shadow", "active"];
const REPLAY_MODES = ["all", "mutating", "off"];
const READ_REPLAY_MODES = ["off", "annotate", "replay"];
const SIDE_EFFECT_MODES = ["off", "fold"];
const RECEIPT_MODES = ["annotate", "off"];

function report(what, error) {
  const message = error instanceof Error ? error.message : String(error);
  console.warn(`@local/tool-ledger-guard: ${what}：${message}`);
}

/** Read one service off a client context owner without throwing. */
function serviceAt(owner, name) {
  try {
    if (owner !== null && owner !== undefined && typeof owner.get === "function") {
      const value = owner.get(name);
      if (value !== undefined && value !== null) return value;
    }
  } catch (error) { /* fall through to the property read */ }
  try {
    const value = owner === null || owner === undefined ? undefined : owner[name];
    return value === undefined || value === null ? undefined : value;
  } catch (error) {
    return undefined;
  }
}

/** inject(names, wire) with fail-soft reporting; the wire runs per owner. */
function injectAt(ctx, names, what, wire) {
  if (ctx === null || ctx === undefined || typeof ctx.inject !== "function") return;
  try {
    ctx.inject(names, (owner) => {
      try { wire(owner); } catch (error) { report(what, error); }
    });
  } catch (error) { report(what, error); }
}

/** Run one registration inside the owner's effect scope when available. */
function serveOn(owner, serve, name) {
  const effect = owner === null || owner === undefined ? undefined : owner.effect;
  if (typeof effect === "function") effect.call(owner, serve, name);
  else serve();
}

// ---------------------------------------------------------------------------
// Pure model — exported for the offline suite; no DOM, no React here.
// ---------------------------------------------------------------------------

function pick(value, fallback) {
  return value === undefined || value === null ? fallback : value;
}

/** One tool name per line; blank lines and surrounding spaces drop. */
function parseToolList(text) {
  if (typeof text !== "string") return [];
  return text.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0);
}

function formatToolList(names) {
  return Array.isArray(names) ? names.join("\n") : "";
}

/** Integers only, at least `min` — the page refuses anything else. */
function isIntAtLeast(raw, min) {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= min;
}

/**
 * Derive the 5 control groups from the volatile snapshot value. Dependency
 * and env facts are DISPLAY-only: the plugin's own seams enforce them at
 * runtime; this page only tells the truth about what is in charge.
 */
function deriveGroups(value) {
  const allOff = pick(value && value.envLockDisable, false) === true;
  const envV3 = pick(value && value.envLockV3, false) === true;
  // Effective protocol mode: a boot-locked TLG_V3 beats the config-layer
  // mirror the form carries, so every dependency below derives from what the
  // plugin actually runs (liveV3Mode's env-lock branch), not the stale value.
  const envMode = envV3 ? String(pick(value && value.envV3Mode, "")).trim().toLowerCase() : "";
  const effectiveV3 = envV3 && V3_MODES.includes(envMode) ? envMode : pick(value && value.v3Mode, "shadow");
  const v3Off = effectiveV3 === "off";
  const depHint = v3Off ? "依赖 TURN_END 协议：协议为 off 时残缺续走不注入。" : null;
  const nudgeHint = allOff || v3Off
    ? null
    : "TURN_END 非 off 时自动提醒被主逻辑停用（协议自身接管收尾提醒），此开关暂不生效。";
  return {
    allDisabled: allOff,
    banner: allOff
      ? "TLG_DISABLE=1 已在启动时整体停用插件（零监听）：本页改动不改变生效值；unset 该环境变量并重启 DSH 后恢复。"
      : null,
    groups: [
      {
        key: "turn-end",
        title: "TURN_END 协议",
        controls: [{
          field: "v3Mode", kind: "select", options: V3_MODES,
          value: effectiveV3, label: "协议模式",
          disabled: allOff || envV3,
          hint: envV3 ? `TLG_V3 环境变量已设置：当前生效 ${effectiveV3}（由环境变量决定），此处修改不影响生效值。` : null,
        }],
      },
      {
        key: "fallback",
        title: "残缺续走",
        hint: depHint,
        controls: [
          { field: "fallbackContinue", kind: "switch", value: pick(value && value.fallbackContinue, true), label: "启用残缺续走", disabled: allOff || v3Off },
          { field: "fallbackMaxPerTurn", kind: "number", min: 1, value: pick(value && value.fallbackMaxPerTurn, 3), label: "每回合注入上限（整数 ≥ 1）", disabled: allOff || v3Off },
        ],
      },
      {
        key: "replay",
        title: "同签名重放",
        hint: "触发次数只约束链式重放；排除名单同时约束链式重放、读类窗口回放与副作用折叠；三者全部设为 off 时同签名重复调用全部真实执行（无回放横幅、无折叠横幅）。",
        controls: [
          {
            field: "replayMode", kind: "select", options: REPLAY_MODES,
            value: pick(value && value.replayMode, "all"), label: "链式重放（all / mutating / off）", disabled: allOff,
            hint: "管连续同签名调用达到触发次数后的缓存回放；mutating 只回放写类/shell。",
          },
          { field: "replayAfter", kind: "number", min: 2, value: pick(value && value.replayAfter, 2), label: "链式触发次数（连续同签名，整数 ≥ 2）", disabled: allOff },
          {
            field: "readReplayMode", kind: "select", options: READ_REPLAY_MODES,
            value: pick(value && value.readReplayMode, "replay"), label: "读类窗口回放（off / annotate / replay）", disabled: allOff,
            hint: "管窗口内跨链的重复读取（A-B-A 形状）；annotate 只标注不回放；触发次数与本项无关。",
          },
          {
            field: "sideEffectPolicy", kind: "select", options: SIDE_EFFECT_MODES,
            value: pick(value && value.sideEffectPolicy, "fold"), label: "副作用折叠（off / fold）", disabled: allOff,
            hint: "管同一回合窗口内同签名副作用调用的折叠（只执行首次）；触发次数与本项无关。",
          },
          {
            field: "replayExclude", kind: "textlist", value: formatToolList(pick(value && value.replayExclude, [])),
            current: pick(value && value.replayExclude, []),
            label: "排除名单（每行一个工具名）", disabled: allOff,
          },
        ],
      },
      {
        key: "watchdog",
        title: "看门狗遥测",
        controls: [{
          field: "receiptCheck", kind: "select", options: RECEIPT_MODES,
          value: pick(value && value.receiptCheck, "annotate"), label: "遥测模式", disabled: allOff,
        }],
      },
      {
        key: "declaration",
        title: "宣告尾检查",
        controls: [
          { field: "declarationLint", kind: "switch", value: pick(value && value.declarationLint, true), label: "启用宣告尾检查", disabled: allOff },
          { field: "autoNudge", kind: "switch", value: pick(value && value.autoNudge, true), label: "自动提醒（检出后限频续写 steer）", disabled: allOff || !v3Off, hint: nudgeHint },
        ],
      },
    ],
  }
}

// ---------------------------------------------------------------------------
// Styles — one small scoped block, injected once while a section is mounted.
// ---------------------------------------------------------------------------

const STYLE_ID = "tlg-settings-style";
const CSS = [
  ".tlg-settings{display:flex;flex-direction:column;gap:12px;max-width:640px;font-size:14px;line-height:1.5}",
  ".tlg-settings .tlg-banner{padding:8px 12px;border:1px solid var(--dsw-alias-border-warning, #b58900);border-radius:6px;color:var(--dsw-alias-label-warning, #8a6d00)}",
  ".tlg-settings .tlg-card{border:1px solid var(--dsw-alias-border-secondary, #d0d0d0);border-radius:8px;padding:12px 14px;display:flex;flex-direction:column;gap:8px}",
  ".tlg-settings .tlg-card-title{font-weight:600}",
  ".tlg-settings .tlg-row{display:flex;align-items:center;justify-content:space-between;gap:12px}",
  ".tlg-settings .tlg-label{color:var(--dsw-alias-label-secondary, #555)}",
  ".tlg-settings .tlg-hint,.tlg-settings .tlg-note{font-size:12px;color:var(--dsw-alias-label-tertiary, #888)}",
  ".tlg-settings .tlg-hint{margin:0}",
  ".tlg-settings select,.tlg-settings input,.tlg-settings textarea{font:inherit;padding:4px 8px;border:1px solid var(--dsw-alias-border-secondary, #d0d0d0);border-radius:6px;background:transparent;color:inherit}",
  ".tlg-settings textarea{min-height:72px;width:100%;resize:vertical;font-family:inherit}",
  ".tlg-settings .tlg-switch{position:relative;width:36px;height:20px;border-radius:10px;border:1px solid var(--dsw-alias-border-secondary, #d0d0d0);background:var(--dsw-alias-fill-tertiary, #ccc);padding:0;cursor:pointer}",
  ".tlg-settings .tlg-switch[aria-checked='true']{background:var(--dsw-alias-fill-primary, #3b82f6)}",
  ".tlg-settings .tlg-switch:disabled,.tlg-settings select:disabled,.tlg-settings input:disabled,.tlg-settings textarea:disabled{opacity:0.45;cursor:not-allowed}",
  ".tlg-settings .tlg-error{font-size:12px;color:var(--dsw-alias-label-danger, #b91c1c)}",
].join("\n");

function ensureStyle() {
  if (typeof document === "undefined") return;
  if (document.getElementById(STYLE_ID) !== null) return;
  const tag = document.createElement("style");
  tag.id = STYLE_ID;
  tag.textContent = CSS;
  document.head.appendChild(tag);
}

// ---------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------

function SwitchControl(props) {
  return react.createElement("button", {
    type: "button",
    className: "tlg-switch",
    role: "switch",
    "aria-checked": props.checked === true,
    "aria-label": props.label,
    disabled: props.disabled === true,
    onClick: () => { if (props.disabled !== true) props.onWrite(!props.checked); },
  });
}

function NumberControl(props) {
  const [draft, setDraft] = react.useState(String(props.value));
  const [invalid, setInvalid] = react.useState(false);
  react.useEffect(() => { setDraft(String(props.value)); setInvalid(false); }, [props.value]);
  const commit = () => {
    const raw = Number(draft);
    if (isIntAtLeast(raw, props.min)) {
      setInvalid(false);
      if (raw !== props.value) props.onWrite(raw);
    } else {
      setInvalid(true);
    }
  };
  return react.createElement("input", {
    type: "text", inputMode: "numeric", className: "tlg-number",
    value: draft, "aria-label": props.label, "aria-invalid": invalid ? "true" : undefined,
    title: invalid ? `需要整数 ≥ ${props.min}` : undefined,
    disabled: props.disabled === true,
    style: invalid ? { borderColor: "var(--dsw-alias-label-danger, #b91c1c)" } : undefined,
    onChange: (event) => setDraft(event.target.value),
    onBlur: commit,
    onKeyDown: (event) => { if (event.key === "Enter") commit(); },
  });
}

/**
 * True when the parsed list is identical to the current EFFECTIVE value —
 * an unchanged commit must stay silent (no explicit override, no revision
 * bump). Exported pure for the offline suite.
 */
function textListEquals(names, current) {
  return Array.isArray(current)
    && names.length === current.length
    && names.every((name, at) => name === current[at]);
}

function TextListControl(props) {
  const [draft, setDraft] = react.useState(props.value);
  react.useEffect(() => { setDraft(props.value); }, [props.value]);
  const commit = () => {
    const names = parseToolList(draft);
    // Compare against the snapshot ARRAY the form carries (`props.current`),
    // never the formatted display string: v3.5.0 compared the parsed list
    // against `props.value` (a string), so EVERY unchanged blur "differed"
    // and wrote the same list back — an explicit override and a revision
    // bump out of nowhere. Unchanged content now writes nothing.
    if (!textListEquals(names, props.current)) props.onWrite(names);
  };
  return react.createElement("textarea", {
    className: "tlg-textlist", value: draft, "aria-label": props.label,
    spellCheck: false, disabled: props.disabled === true,
    placeholder: "wait_agent\njob_output",
    onChange: (event) => setDraft(event.target.value),
    onBlur: commit,
  });
}

function SelectControl(props) {
  return react.createElement("select", {
    className: "tlg-select", value: props.value, "aria-label": props.label,
    disabled: props.disabled === true,
    onChange: (event) => props.onWrite(event.target.value),
  }, props.options.map(option => react.createElement("option", { key: option, value: option }, option)));
}

// ---------------------------------------------------------------------------
// The section component (slot content) — reads the shared settings mirror.
// ---------------------------------------------------------------------------

function SettingsSection(props) {
  ensureStyle();
  const holder = props.formRef;
  const form = holder === undefined || holder === null ? undefined : holder.current;
  const binds = react.useMemo(() => (form === undefined || form === null ? null : {
    subscribe: (listener) => form.subscribe(listener),
    get: () => form.getSnapshot(),
  }), [form]);
  const snapshot = react.useSyncExternalStore(
    binds === null ? () => () => undefined : binds.subscribe,
    binds === null ? () => null : binds.get,
    binds === null ? () => null : binds.get,
  );
  const [refused, setRefused] = react.useState(false);
  const write = react.useCallback((field, value) => {
    if (form === undefined || form === null) return;
    setRefused(false);
    form.set(field, value).then((accepted) => {
      if (accepted === false) setRefused(true);
    }, () => setRefused(true));
  }, [form]);

  if (binds === null || snapshot === null || snapshot.status === "loading") {
    return react.createElement("div", { className: "tlg-settings" },
      react.createElement("p", { className: "tlg-note" }, "正在读取 tool-ledger-guard 的当前配置…"));
  }
  if (snapshot.status === "unavailable") {
    return react.createElement("div", { className: "tlg-settings" },
      react.createElement("p", { className: "tlg-note" },
        "当前连接的 DSH 没有把 tool-ledger-guard 作为可配置条目暴露给设置服务；请确认插件已安装、已启用且重装后重启过一次。"));
  }
  const model = deriveGroups(snapshot.value);
  const children = [];
  if (model.banner !== null) {
    children.push(react.createElement("p", { key: "banner", className: "tlg-banner", role: "status" }, model.banner));
  }
  for (const group of model.groups) {
    const rows = [];
    if (group.hint !== null && group.hint !== undefined) {
      rows.push(react.createElement("p", { key: "dep", className: "tlg-hint" }, group.hint));
    }
    for (const control of group.controls) {
      const onWrite = (value) => write(control.field, value);
      const body = control.kind === "switch"
        ? react.createElement(SwitchControl, { key: control.field, checked: control.value === true, label: control.label, disabled: control.disabled, onWrite })
        : control.kind === "number"
          ? react.createElement(NumberControl, { key: control.field, value: control.value, min: control.min, label: control.label, disabled: control.disabled, onWrite })
          : control.kind === "textlist"
            ? react.createElement(TextListControl, { key: control.field, value: control.value, current: control.current, label: control.label, disabled: control.disabled, onWrite })
            : react.createElement(SelectControl, { key: control.field, value: control.value, options: control.options, label: control.label, disabled: control.disabled, onWrite });
      rows.push(react.createElement("div", { key: control.field, className: "tlg-row" },
        react.createElement("span", { className: "tlg-label" }, control.label),
        body));
      if (control.hint) {
        rows.push(react.createElement("p", { key: `${control.field}-hint`, className: "tlg-hint" }, control.hint));
      }
    }
    children.push(react.createElement("section", { key: group.key, className: "tlg-card" },
      react.createElement("div", { className: "tlg-card-title" }, group.title),
      ...rows));
  }
  if (refused) {
    children.push(react.createElement("p", { key: "refused", className: "tlg-error", role: "alert" },
      "未保存：设置服务拒绝了这次修改（值未通过校验或版本冲突），页面已回到宿主的当前值。"));
  }
  children.push(react.createElement("p", { key: "footer", className: "tlg-note" },
    "改动保存到当前 profile 的插件配置并立即生效（volatile 热更新，无需重启）；TLG_V3 / TLG_DISABLE 为启动级环境变量，优先于此页。"));
  return react.createElement("div", { className: "tlg-settings" }, children);
}

// ---------------------------------------------------------------------------
// apply — register the settings.section slot; configForms attaches when the
// settings base arrives (inject edge orders it, late arrival still wires).
// ---------------------------------------------------------------------------

function apply(ctx) {
  const formRef = { current: undefined };
  injectAt(ctx, ["configForms"], "设置镜像未挂载", (owner) => {
    const forms = serviceAt(owner, "configForms");
    if (forms === undefined || typeof forms.get !== "function") return;
    try { formRef.current = forms.get(NS) ?? undefined; } catch (error) { report("配置表单读取失败", error); }
  });
  injectAt(ctx, ["slots"], "设置分区未挂载", (owner) => {
    const slots = serviceAt(owner, "slots");
    if (slots === undefined || typeof slots.inject !== "function" || typeof slots.register !== "function") return;
    serveOn(owner, () => slots.inject(SECTION_SLOT, () => slots.register({
      name: SECTION_SLOT,
      id: NS,
      order: SECTION_ORDER,
      label: () => SECTION_LABEL,
      inject: () => ({ formRef }),
    }, SettingsSection)), "tool-ledger-guard 设置分区");
  });
}

exports.apply = apply;
exports.NS = NS;
exports.SECTION_LABEL = SECTION_LABEL;
exports.deriveGroups = deriveGroups;
exports.parseToolList = parseToolList;
exports.formatToolList = formatToolList;
exports.textListEquals = textListEquals;
exports.isIntAtLeast = isIntAtLeast;
exports.SettingsSection = SettingsSection;

return module.exports; } });
