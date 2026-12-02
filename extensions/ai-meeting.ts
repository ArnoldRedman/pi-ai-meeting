/**
 * /ai-meeting:config —— 多模型会议设置面板
 *
 * 席位与语言写在 <pi 配置目录>/ai-meeting.json，skill 开会前读这个文件。
 * 交互模式下打开浮层面板（类似 open-tui）：支持单独替换某一席的模型、切换思考档位、
 * 增删席位、编辑简称与备注、切换中英文界面、重置默认席位，以及跳转原始 JSON 编辑；
 * `/ai-meeting:config raw` 直接用编辑器改 JSON。
 *
 * 一条硬不变量：**坏配置绝不能被当成"没有配置"**。把两者混起来会在用户手写 JSON
 * 打错一个逗号时，静默把他的席位、name、note 覆盖成自动生成的默认四席。
 */
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  Box,
  fuzzyFilter,
  Input,
  Key,
  matchesKey,
  SelectList,
  Text,
  truncateToWidth,
  type Focusable,
  type SelectItem,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// pi 的思考档位全集，顺序即强弱顺序
const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const MAX_SEATS = 8;
// name 会被会议脚本当 workflow key，key 的合法字符集是它自己的硬约束
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
// 占位名：新配置/换过模型的席位不知道自己该叫什么，就写这个，由 AI 首次开会时按实际模型起名
// 并写回配置。多席同时占位是合法的（会议脚本会把 workflow key 去重成 seat / seat-2）
const PLACEHOLDER = "seat";

type Language = "zh" | "en";

type Seat = {
  provider: string;
  model: string;
  thinking: string;
  name?: string;
  note?: string;
};

type Config = {
  version: 1;
  language?: Language;
  seats: Seat[];
};

type ConfigRead =
  | { kind: "missing" }
  | { kind: "ok"; config: Config }
  | { kind: "invalid"; error: string; raw: string | null };

type ModelRegistry = ExtensionCommandContext["modelRegistry"];
type Model = ReturnType<ModelRegistry["getAvailable"]>[number];

type PanelTab = "seats" | "settings";
type PanelView =
  | { kind: "main" }
  | { kind: "seat"; index: number }
  | { kind: "model-picker"; mode: "replace" | "add"; index?: number; returnTo: "main" | "seat" }
  | { kind: "input"; field: "name" | "note"; index: number };

type PanelResult = { kind: "closed"; changed: boolean } | { kind: "raw" };

const COPY = {
  zh: {
    title: "AI Meeting 设置",
    tabs: {
      seats: (n: number) => `席位 (${n})`,
      settings: "设置",
    },
    hints: {
      seats: "Tab/←/→: 切页 · ↑/↓: 移动 · Enter: 编辑 · m: 换模型 · Space: 换档位 · a: 添加 · d: 删除 · Esc/q: 关闭",
      settings: "Tab/←/→: 切页 · ↑/↓: 移动 · Enter/Space: 修改 · Esc/q: 关闭",
      seatDetail: "↑/↓: 移动 · Enter/Space: 修改 · ←/→: 切档位 · Esc: 返回",
      modelPicker: "输���筛选 · ↑/↓: 选择 · Enter: 确认 · Esc: 返回",
      inputName: "Enter: 保存 · 留空恢复占位名 seat · Esc: 取消",
      inputNote: "Enter: 保存 · 留空清除备注 · Esc: 取消",
    },
    addSeat: "+ 添加席位",
    addSeatDesc: (count: number) => `最多 ${MAX_SEATS} 席（当前 ${count}）`,
    placeholderTag: "占位",
    placeholderHint: `占位名 ${PLACEHOLDER} 会在开会前由 AI 按实际模型改成短代号`,
    noteLabel: "备注",
    emptyValue: "(空)",
    seatDetailTitle: (index: number, label: string) => `席位 #${index + 1}（${label}）`,
    fields: {
      model: "模型",
      thinking: "思考档位",
      name: "席位简称",
      note: "备注",
      deleteSeat: "删除此席位",
      back: "← 返回席位列表",
    },
    modelPickerTitle: {
      add: "添加席位：选择模型",
      replace: (index: number) => `替换席位 #${index + 1} 的模型`,
    },
    filterPlaceholder: "输入供应商或模型名模糊筛选...",
    noMatchingModels: "没有匹配的可用模型",
    modelTags: {
      current: "当前",
      inUse: "已用",
    },
    inputTitle: {
      name: (index: number) => `编辑席位 #${index + 1} 简称`,
      note: (index: number) => `编辑席位 #${index + 1} 备注`,
    },
    inputPlaceholder: {
      name: "字母数字开头，可含 . _ -（留空恢复 seat）",
      note: "简短记录该席特点（留空清除）",
    },
    settings: {
      language: "界面与会议语言",
      languageValue: { zh: "简体中文", en: "English" },
      resetDefaults: "重置为默认席位",
      resetDesc: "按当前可用模型重新挑最多 4 席",
      resetConfirm: "再按一次 Enter/Space 确认重置",
      editRaw: "编辑原始 JSON",
      editRawDesc: "关闭面板并打开 JSON 编辑器",
    },
    status: {
      saved: (file: string) => `已自动保存 · ${file}`,
      minOneSeat: "至少保留 1 个席位",
      maxSeats: `最多只能配置 ${MAX_SEATS} 个席位`,
      noModels: "当前没有可用模型，先用 /login 配置供应商",
      seatAdded: (ref: string) => `已添加席位：${ref}`,
      seatReplaced: (index: number, ref: string) => `席位 #${index + 1} 已换为 ${ref}`,
      seatRemoved: (index: number) => `已删除席位 #${index + 1}`,
      resetDone: (count: number) => `已重置为 ${count} 个默认席位`,
      langChanged: "语言已切换为 简体中文",
      moreWarnings: (n: number) => `另有 ${n} 条警告`,
    },
    cli: {
      invalidStopped: (file: string, error: string) =>
        `配置文件有问题，已停下、不做任何改动：${file}\n${error}\n修好后重跑，或用 /ai-meeting:config raw 在这里改`,
      generatedDefault: (file: string) => `已按当前可用模型生成默认配置：${file}`,
      configHeader: (file: string) => `ai-meeting 配置：${file}`,
      cancelled: "已取消，配置未改动",
      written: (file: string) => `已写入 ${file}`,
      editorTitle: "ai-meeting.json（保存后校验，Esc 取消）",
      jsonParseError: (error: string) => `JSON 解析失败：${error}`,
      confirmInvalidTitle: "配置有问题，仍要保存？",
      closeWithWarnings: (problems: string) => `配置已保存，但仍有问题待处理：\n${problems}`,
    },
  },
  en: {
    title: "AI Meeting Settings",
    tabs: {
      seats: (n: number) => `Seats (${n})`,
      settings: "Settings",
    },
    hints: {
      seats: "Tab/←/→: tabs · ↑/↓: move · Enter: edit · m: swap model · Space: thinking · a: add · d: remove · Esc/q: close",
      settings: "Tab/←/→: tabs · ↑/↓: move · Enter/Space: change · Esc/q: close",
      seatDetail: "↑/↓: move · Enter/Space: edit · ←/→: thinking · Esc: back",
      modelPicker: "Type to filter · ↑/↓: move · Enter: select · Esc: back",
      inputName: "Enter: save · empty resets to seat · Esc: cancel",
      inputNote: "Enter: save · empty clears note · Esc: cancel",
    },
    addSeat: "+ Add seat",
    addSeatDesc: (count: number) => `Up to ${MAX_SEATS} seats (${count} now)`,
    placeholderTag: "placeholder",
    placeholderHint: `Placeholder "${PLACEHOLDER}" will be renamed by AI from the actual model before the meeting`,
    noteLabel: "Note",
    emptyValue: "(empty)",
    seatDetailTitle: (index: number, label: string) => `Seat #${index + 1} (${label})`,
    fields: {
      model: "Model",
      thinking: "Thinking",
      name: "Name",
      note: "Note",
      deleteSeat: "Remove seat",
      back: "← Back to seats",
    },
    modelPickerTitle: {
      add: "Add Seat: Choose Model",
      replace: (index: number) => `Replace Model for Seat #${index + 1}`,
    },
    filterPlaceholder: "Type provider or model to filter...",
    noMatchingModels: "No matching available models",
    modelTags: {
      current: "current",
      inUse: "in use",
    },
    inputTitle: {
      name: (index: number) => `Edit Seat #${index + 1} Name`,
      note: (index: number) => `Edit Seat #${index + 1} Note`,
    },
    inputPlaceholder: {
      name: "Alphanumeric start, allows . _ - (empty = seat)",
      note: "Short note for this seat (empty clears)",
    },
    settings: {
      language: "Language",
      languageValue: { zh: "简体中文", en: "English" },
      resetDefaults: "Reset to default seats",
      resetDesc: "Pick up to 4 available models across providers",
      resetConfirm: "Press Enter/Space again to confirm reset",
      editRaw: "Edit raw JSON",
      editRawDesc: "Close panel and open the JSON editor",
    },
    status: {
      saved: (file: string) => `Auto-saved · ${file}`,
      minOneSeat: "At least 1 seat is required",
      maxSeats: `At most ${MAX_SEATS} seats are allowed`,
      noModels: "No available models. Run /login to configure a provider first.",
      seatAdded: (ref: string) => `Added seat: ${ref}`,
      seatReplaced: (index: number, ref: string) => `Seat #${index + 1} set to ${ref}`,
      seatRemoved: (index: number) => `Removed seat #${index + 1}`,
      resetDone: (count: number) => `Reset to ${count} default seats`,
      langChanged: "Language switched to English",
      moreWarnings: (n: number) => `+${n} more warning(s)`,
    },
    cli: {
      invalidStopped: (file: string, error: string) =>
        `Config file is invalid; stopped without modifying anything: ${file}\n${error}\nFix it and retry, or run /ai-meeting:config raw to edit it here.`,
      generatedDefault: (file: string) => `Generated default config from available models: ${file}`,
      configHeader: (file: string) => `ai-meeting config: ${file}`,
      cancelled: "Cancelled; config unchanged",
      written: (file: string) => `Saved ${file}`,
      editorTitle: "ai-meeting.json (validated on save, Esc to cancel)",
      jsonParseError: (error: string) => `JSON parse failed: ${error}`,
      confirmInvalidTitle: "Config has issues. Save anyway?",
      closeWithWarnings: (problems: string) => `Config saved with warnings:\n${problems}`,
    },
  },
} as const;

function normalizeLanguage(value: unknown): Language {
  return value === "en" ? "en" : "zh";
}

function configPath(): string {
  return join(getAgentDir(), "ai-meeting.json");
}

// 模型自己声明的可用档位；没声明 thinkingLevelMap 时 pi 走供应商默认，所有档都给
function levelsFor(model: Model): string[] {
  const map = model.thinkingLevelMap;
  if (!map) return [...LEVELS];
  const supported = LEVELS.filter((level) => {
    const value = (map as Record<string, unknown>)[level];
    return value !== null && value !== undefined;
  });
  return supported.length > 0 ? supported : [...LEVELS];
}

// 默认档位取中档：既不是关掉思考，也不默认烧最多 token
function defaultLevel(model: Model): string {
  const levels = levelsFor(model);
  if (levels.includes("medium")) return "medium";
  if (levels.includes("high")) return "high";
  const nonMax = levels.filter((level) => level !== "max");
  return nonMax.length > 0 ? nonMax[nonMax.length - 1] : levels[levels.length - 1];
}

function chatModels(registry: ModelRegistry): Model[] {
  return registry.getAvailable().filter((model) => !model.type || model.type === "chat");
}

// 跨供应商轮转取席，同一模型 id 只取一次——别名供应商会让四席其实是同一个模型
function defaultSeats(registry: ModelRegistry, preferredProvider?: string): Seat[] {
  const models = chatModels(registry);
  const providers = [...new Set(models.map((model) => model.provider))].sort();
  if (preferredProvider && providers.includes(preferredProvider)) {
    providers.splice(providers.indexOf(preferredProvider), 1);
    providers.unshift(preferredProvider);
  }
  const used = new Set<string>();
  const picked: Seat[] = [];
  for (let round = 0; picked.length < 4; round += 1) {
    let added = false;
    for (const provider of providers) {
      const model = models.filter((candidate) => candidate.provider === provider)[round];
      if (!model || picked.length >= 4 || used.has(model.id)) continue;
      used.add(model.id);
      picked.push({ provider, model: model.id, thinking: defaultLevel(model) });
      added = true;
    }
    if (!added) break;
  }
  return picked.map((seat) => ({ ...seat, name: PLACEHOLDER }));
}

// 三种结果分开返回：读不到（missing）/ 读得到但坏了（invalid）/ 正常（ok）
function readConfig(file: string): ConfigRead {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return { kind: "missing" };
    // 读不动（权限等）不等于没有：当成 invalid，绝不覆盖
    return { kind: "invalid", error: error instanceof Error ? error.message : String(error), raw: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { kind: "invalid", error: `JSON 解析失败：${error instanceof Error ? error.message : String(error)}`, raw };
  }
  const problems = validateShape(parsed);
  if (problems.length > 0) return { kind: "invalid", error: problems.join("；"), raw };
  return { kind: "ok", config: parsed as Config };
}

function describe(config: Config): string {
  const lang = normalizeLanguage(config.language);
  const copy = COPY[lang];
  const lines = config.seats.map((seat, index) => {
    const shown =
      seat.name === undefined
        ? ""
        : seat.name === PLACEHOLDER
          ? `${PLACEHOLDER}（${copy.placeholderTag}）`
          : seat.name;
    const label = shown ? `${index + 1}. ${shown}` : `${index + 1}.`;
    return `${label}  ${seat.provider}/${seat.model}  :${seat.thinking}${seat.note ? `  ${seat.note}` : ""}`;
  });
  if (config.seats.some((seat) => seat.name === PLACEHOLDER)) {
    lines.push(copy.placeholderHint);
  }
  return lines.join("\n");
}

function writeConfig(file: string, config: Config): void {
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

// print/json 模式下 ctx.ui.notify 是空操作，错误会被完全吞掉（连个输都没有）——那种时候必须打到 stdout
function report(ctx: ExtensionCommandContext, message: string, type: "info" | "warning" | "error" = "info"): void {
  if (ctx.hasUI) ctx.ui.notify(message, type);
  else console.log(message);
}

// 只查结构，够不够开会由 validate 判；输入可能是任何合法 JSON，所以不许抛异常
function validateShape(config: unknown, lang: Language = "zh"): string[] {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return [lang === "en" ? "Top level must be a JSON object" : "顶层必须是一个对象"];
  }
  const seats = (config as { seats?: unknown }).seats;
  if (!Array.isArray(seats)) {
    return [lang === "en" ? "seats must be an array" : "seats 必须是数组"];
  }
  return [];
}

// 返回问题描述数组；空数组代表通过。同样是任何合法 JSON 进来都不许抛（raw 路径直接喂它）
function validate(config: unknown, registry: ModelRegistry, lang: Language = "zh"): string[] {
  const shape = validateShape(config, lang);
  if (shape.length > 0) return shape;
  const typed = config as Config;
  const seats = typed.seats;
  const problems: string[] = [];
  if (typed.language !== undefined && typed.language !== "zh" && typed.language !== "en") {
    problems.push(
      lang === "en"
        ? `language "${String(typed.language)}" must be "zh" or "en"`
        : `language「${String(typed.language)}」只能是 zh 或 en`,
    );
  }
  if (seats.length === 0) problems.push(lang === "en" ? "seats cannot be empty" : "seats 不能为空");
  if (seats.length > MAX_SEATS) {
    problems.push(lang === "en" ? `At most ${MAX_SEATS} seats are allowed` : `席位最多 ${MAX_SEATS} 个`);
  }
  const names = new Set<string>();
  const models = new Set<string>();
  seats.forEach((seat, index) => {
    const where = lang === "en" ? `Seat #${index + 1}` : `第 ${index + 1} 席`;
    if (!seat || typeof seat !== "object") {
      problems.push(lang === "en" ? `${where} must be an object` : `${where} 必须是对象`);
      return;
    }
    if (!seat.provider || !seat.model) {
      problems.push(lang === "en" ? `${where} is missing provider or model` : `${where} 缺 provider 或 model`);
    }
    if (!LEVELS.includes(seat.thinking)) {
      problems.push(
        lang === "en"
          ? `${where} thinking "${seat.thinking}" is not a valid level`
          : `${where} 的档位 ${seat.thinking} 不是 pi 认识的档位`,
      );
    }
    if (seat.name !== undefined) {
      if (typeof seat.name !== "string" || !NAME_PATTERN.test(seat.name)) {
        problems.push(
          lang === "en"
            ? `${where} name "${seat.name}" must start with alphanumeric and only use . _ -`
            : `${where} 的 name「${seat.name}」只能用字母数字和 . _ -，且以字母数字开头`,
        );
      } else if (seat.name !== PLACEHOLDER && names.has(seat.name)) {
        problems.push(
          lang === "en"
            ? `${where} name "${seat.name}" duplicates an earlier seat`
            : `${where} 的 name「${seat.name}」和前面的席位重名（会把两席合成一席）`,
        );
      } else {
        names.add(seat.name);
      }
    }
    if (seat.provider && seat.model) {
      const ref = `${seat.provider}/${seat.model}`;
      if (models.has(ref)) {
        problems.push(
          lang === "en"
            ? `${where} ${ref} duplicates another seat (not an independent perspective)`
            : `${where} 的 ${ref} 和其他席位是同一个模型（不算独立视角）`,
        );
      } else {
        models.add(ref);
      }
      if (!registry.find(seat.provider, seat.model)) {
        problems.push(
          lang === "en"
            ? `${where} ${ref} is not in the current model registry`
            : `${where} 的 ${ref} 不在当前模型注册表里`,
        );
      }
    }
  });
  return problems;
}

// 把选好的模型配上 name/note。手写的 name/note 认模型不认序号：同一个模型留在会议里就保住
// 简称和实测备注，换了模型就不继承旧名字——换回占位名，等 AI 首次开会时按实际模型重新取
function assembleSeats(picked: Array<Omit<Seat, "name" | "note">>, current: Seat[]): Seat[] {
  const unclaimed = [...current];
  return picked.map((choice) => {
    const at = unclaimed.findIndex(
      (seat) => seat.provider === choice.provider && seat.model === choice.model,
    );
    const previous = at >= 0 ? unclaimed.splice(at, 1)[0] : undefined;
    return {
      ...choice,
      name: previous?.name ?? PLACEHOLDER,
      ...(previous?.note ? { note: previous.note } : {}),
    };
  });
}

// 替换单个席位的模型：若模型真的变了，name 回到占位名且清空 note；若模型没变则保留原简称与备注
function replaceSeatModel(seats: Seat[], index: number, model: Model): Seat[] {
  const current = seats[index];
  if (!current) return seats;
  const levels = levelsFor(model);
  const thinking = levels.includes(current.thinking) ? current.thinking : defaultLevel(model);
  const sameModel = current.provider === model.provider && current.model === model.id;
  const updated: Seat = sameModel
    ? { ...current, thinking }
    : { provider: model.provider, model: model.id, thinking, name: PLACEHOLDER };
  return seats.map((seat, i) => (i === index ? updated : seat));
}

// 在该模型支持的思考档位中循环切换（找不到模型时回退到全集 LEVELS）
function cycleSeatThinking(seats: Seat[], index: number, model: Model | undefined, delta: 1 | -1 = 1): Seat[] {
  const current = seats[index];
  if (!current) return seats;
  const levels = model ? levelsFor(model) : [...LEVELS];
  const at = levels.indexOf(current.thinking);
  const nextIndex = at < 0 ? 0 : (at + delta + levels.length) % levels.length;
  const thinking = levels[nextIndex] ?? levels[0];
  return seats.map((seat, i) => (i === index ? { ...seat, thinking } : seat));
}

function addSeat(seats: Seat[], model: Model): Seat[] {
  if (seats.length >= MAX_SEATS) return seats;
  return [...seats, { provider: model.provider, model: model.id, thinking: defaultLevel(model), name: PLACEHOLDER }];
}

function removeSeat(seats: Seat[], index: number): Seat[] {
  if (seats.length <= 1 || index < 0 || index >= seats.length) return seats;
  return seats.filter((_, i) => i !== index);
}

type SeatMetaPatch = { name?: string; note?: string };

function updateSeatMeta(seats: Seat[], index: number, patch: SeatMetaPatch): Seat[] {
  const current = seats[index];
  if (!current) return seats;
  const next: Seat = { ...current };
  if (patch.name !== undefined) {
    const trimmed = patch.name.trim();
    next.name = trimmed === "" ? PLACEHOLDER : trimmed;
  }
  if (patch.note !== undefined) {
    const trimmed = patch.note.trim();
    if (trimmed === "") delete next.note;
    else next.note = trimmed;
  }
  return seats.map((seat, i) => (i === index ? next : seat));
}

// 标记哪些席位存在配置问题（用于列表里标 ⚠）
function seatIssueIndices(seats: Seat[], registry: ModelRegistry): Set<number> {
  const bad = new Set<number>();
  const seenModels = new Map<string, number>();
  const seenNames = new Map<string, number>();
  seats.forEach((seat, index) => {
    if (!seat.provider || !seat.model || !LEVELS.includes(seat.thinking)) bad.add(index);
    const ref = `${seat.provider}/${seat.model}`;
    if (seat.provider && seat.model) {
      if (seenModels.has(ref)) {
        bad.add(index);
        bad.add(seenModels.get(ref)!);
      } else {
        seenModels.set(ref, index);
      }
      if (!registry.find(seat.provider, seat.model)) bad.add(index);
    }
    if (seat.name !== undefined) {
      if (!NAME_PATTERN.test(seat.name)) bad.add(index);
      else if (seat.name !== PLACEHOLDER) {
        if (seenNames.has(seat.name)) {
          bad.add(index);
          bad.add(seenNames.get(seat.name)!);
        } else {
          seenNames.set(seat.name, index);
        }
      }
    }
  });
  return bad;
}

function makeSelectTheme(theme: Theme) {
  return {
    selectedPrefix: (t: string) => theme.fg("accent", t),
    selectedText: (t: string) => theme.fg("accent", t),
    description: (t: string) => theme.fg("muted", t),
    scrollInfo: (t: string) => theme.fg("dim", t),
    noMatch: (t: string) => theme.fg("warning", t),
  };
}

// 直接编辑 JSON：保存时校验，不合法就带着原文重新打开（draft 是文本，坏配置也能进来修）
async function editRaw(ctx: ExtensionCommandContext, draft: string, lang: Language): Promise<Config | undefined> {
  const copy = COPY[lang].cli;
  let text = draft;
  for (;;) {
    const input = await ctx.ui.editor(copy.editorTitle, text);
    if (input === undefined) return undefined;
    text = input;
    let parsed: unknown;
    try {
      parsed = JSON.parse(input);
    } catch (error) {
      ctx.ui.notify(copy.jsonParseError(error instanceof Error ? error.message : String(error)), "error");
      continue;
    }
    const problems = validate(parsed, ctx.modelRegistry, lang);
    if (problems.length > 0) {
      const proceed = await ctx.ui.confirm(copy.confirmInvalidTitle, problems.join("\n"));
      if (!proceed) continue;
    }
    return parsed as Config;
  }
}

class MeetingConfigUi implements Focusable {
  readonly capturesViewportInput = true;
  private _focused = false;
  private tab: PanelTab = "seats";
  private view: PanelView = { kind: "main" };
  private config: Config;
  private changed = false;
  private statusText: string;
  private statusTone: "dim" | "warning" | "error" = "dim";
  private pendingResetConfirm = false;

  private readonly selectedSeatItem = { value: "seat:0" };
  private selectedSettingId = "language";
  private selectedDetailId = "model";

  private activeList: SelectList | undefined;
  private activeInput: Input | undefined;
  private inputError: string | undefined;
  private pickerModels: Model[] = [];

  private readonly container: Box;
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly registry: ModelRegistry;
  private readonly preferredProvider: string | undefined;
  private readonly file: string;
  private readonly onSave: (config: Config) => void;
  private readonly onDone: (result: PanelResult) => void;
  private layoutWidth: number | undefined;
  private layoutRows: number | undefined;
  private cachedLines: readonly string[] | undefined;

  constructor(options: {
    tui: TUI;
    theme: Theme;
    registry: ModelRegistry;
    preferredProvider?: string;
    file: string;
    config: Config;
    onSave: (config: Config) => void;
    onDone: (result: PanelResult) => void;
  }) {
    this.tui = options.tui;
    this.theme = options.theme;
    this.registry = options.registry;
    this.preferredProvider = options.preferredProvider;
    this.file = options.file;
    this.config = structuredClone(options.config);
    this.onSave = options.onSave;
    this.onDone = options.onDone;
    this.statusText = COPY[this.lang()].status.saved(this.file);
    this.container = new Box(1, 1, (s: string) => options.theme.bg("customMessageBg", s));
    this.rebuild();
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    if (this.activeInput) this.activeInput.focused = value;
  }

  private lang(): Language {
    return normalizeLanguage(this.config.language);
  }

  private copy() {
    return COPY[this.lang()];
  }

  private availableModels(): Model[] {
    return [...chatModels(this.registry)].sort((a, b) =>
      `${a.provider}/${a.id}`.localeCompare(`${b.provider}/${b.id}`),
    );
  }

  private commit(next: Config, message?: string, tone: "dim" | "warning" | "error" = "dim"): void {
    this.config = next;
    this.changed = true;
    this.onSave(this.config);
    this.statusText = message ?? this.copy().status.saved(this.file);
    this.statusTone = tone;
  }

  private flash(message: string, tone: "dim" | "warning" | "error" = "warning"): void {
    this.statusText = message;
    this.statusTone = tone;
  }

  private selectedSeatIndex(): number | undefined {
    if (this.view.kind === "seat") return this.view.index;
    const item = this.activeList?.getSelectedItem();
    if (!item || !item.value.startsWith("seat:")) return undefined;
    const index = Number.parseInt(item.value.slice(5), 10);
    return Number.isNaN(index) ? undefined : index;
  }

  private switchTab(offset: number): void {
    const tabs: PanelTab[] = ["seats", "settings"];
    const idx = tabs.indexOf(this.tab);
    this.tab = tabs[(idx + offset + tabs.length) % tabs.length]!;
    this.pendingResetConfirm = false;
    this.rebuild();
  }

  private openModelPicker(mode: "replace" | "add", index: number | undefined, returnTo: "main" | "seat"): void {
    const models = this.availableModels();
    if (models.length === 0) {
      this.flash(this.copy().status.noModels, "error");
      this.rebuild();
      return;
    }
    this.pickerModels = models;
    this.view = { kind: "model-picker", mode, index, returnTo };
    this.activeInput = new Input({
      prompt: "  > ",
      placeholder: this.copy().filterPlaceholder,
      placeholderStyle: (t) => this.theme.fg("dim", t),
    });
    this.activeInput.focused = this._focused;
    this.rebuild();
  }

  private openTextInput(field: "name" | "note", index: number): void {
    const seat = this.config.seats[index];
    if (!seat) return;
    this.view = { kind: "input", field, index };
    this.inputError = undefined;
    const copy = this.copy();
    this.activeInput = new Input({
      prompt: "  > ",
      placeholder: copy.inputPlaceholder[field],
      placeholderStyle: (t) => this.theme.fg("dim", t),
    });
    const initial = field === "name" ? (seat.name === PLACEHOLDER ? "" : seat.name ?? "") : seat.note ?? "";
    if (initial) {
      this.activeInput.setValue(initial);
      // 光标移到末尾，方便直接退格编辑
      this.activeInput.handleInput("\x05");
    }
    this.activeInput.focused = this._focused;
    this.rebuild();
  }

  private applyModelChoice(model: Model): void {
    if (this.view.kind !== "model-picker") return;
    const { mode, index, returnTo } = this.view;
    const ref = `${model.provider}/${model.id}`;
    if (mode === "add") {
      if (this.config.seats.length >= MAX_SEATS) {
        this.flash(this.copy().status.maxSeats, "warning");
      } else {
        const seats = addSeat(this.config.seats, model);
        this.selectedSeatItem.value = `seat:${seats.length - 1}`;
        this.commit({ ...this.config, version: 1, seats }, this.copy().status.seatAdded(ref));
      }
      this.activeInput = undefined;
      this.view = { kind: "main" };
      this.rebuild();
      return;
    }

    if (index !== undefined && this.config.seats[index]) {
      const seats = replaceSeatModel(this.config.seats, index, model);
      this.selectedSeatItem.value = `seat:${index}`;
      this.commit({ ...this.config, version: 1, seats }, this.copy().status.seatReplaced(index, ref));
      this.activeInput = undefined;
      this.view = returnTo === "seat" ? { kind: "seat", index } : { kind: "main" };
      this.rebuild();
    }
  }

  private submitTextInput(): void {
    if (this.view.kind !== "input" || !this.activeInput) return;
    const { field, index } = this.view;
    const raw = this.activeInput.getValue().trim();
    const lang = this.lang();

    if (field === "name" && raw !== "") {
      if (!NAME_PATTERN.test(raw)) {
        this.inputError =
          lang === "en"
            ? "Name must start with a letter/digit and only use . _ -"
            : "简称须以字母数字开头，只能包含字母、数字和 . _ -";
        this.rebuild();
        return;
      }
      if (raw !== PLACEHOLDER) {
        const dup = this.config.seats.some((s, i) => i !== index && s.name === raw);
        if (dup) {
          this.inputError =
            lang === "en" ? `Name "${raw}" is already used by another seat` : `简称「${raw}」与其他席位重名`;
          this.rebuild();
          return;
        }
      }
    }

    const seats = updateSeatMeta(this.config.seats, index, field === "name" ? { name: raw } : { note: raw });
    this.commit({ ...this.config, version: 1, seats });
    this.activeInput = undefined;
    this.inputError = undefined;
    this.view = { kind: "seat", index };
    this.rebuild();
  }

  private cycleThinkingAt(index: number, delta: 1 | -1 = 1): void {
    const seat = this.config.seats[index];
    if (!seat) return;
    const model = this.registry.find(seat.provider, seat.model);
    const seats = cycleSeatThinking(this.config.seats, index, model, delta);
    this.commit({ ...this.config, version: 1, seats });
    this.rebuild();
  }

  private deleteSeatAt(index: number): void {
    if (this.config.seats.length <= 1) {
      this.flash(this.copy().status.minOneSeat, "warning");
      this.rebuild();
      return;
    }
    const seats = removeSeat(this.config.seats, index);
    const nextIndex = Math.min(index, seats.length - 1);
    this.selectedSeatItem.value = `seat:${nextIndex}`;
    this.commit({ ...this.config, version: 1, seats }, this.copy().status.seatRemoved(index));
    this.view = { kind: "main" };
    this.rebuild();
  }

  private activateSetting(id: string): void {
    this.selectedSettingId = id;
    if (id !== "reset") this.pendingResetConfirm = false;

    if (id === "language") {
      const nextLang: Language = this.lang() === "zh" ? "en" : "zh";
      const nextConfig: Config = { ...this.config, version: 1, language: nextLang };
      this.commit(nextConfig, COPY[nextLang].status.langChanged);
      this.rebuild();
      return;
    }

    if (id === "reset") {
      if (!this.pendingResetConfirm) {
        this.pendingResetConfirm = true;
        this.flash(this.copy().settings.resetConfirm, "warning");
        this.rebuild();
        return;
      }
      this.pendingResetConfirm = false;
      const seats = defaultSeats(this.registry, this.preferredProvider);
      if (seats.length === 0) {
        this.flash(this.copy().status.noModels, "error");
        this.rebuild();
        return;
      }
      this.selectedSeatItem.value = "seat:0";
      this.commit({ ...this.config, version: 1, seats }, this.copy().status.resetDone(seats.length));
      this.rebuild();
      return;
    }

    if (id === "raw") {
      this.onDone({ kind: "raw" });
    }
  }

  private appendWarningsAndStatus(contentWidth: number): void {
    const problems = validate(this.config, this.registry, this.lang());
    if (problems.length > 0) {
      const shown = problems.slice(0, 2);
      for (const issue of shown) {
        this.container.addChild(
          new Text(this.theme.fg("warning", truncateToWidth(`⚠ ${issue}`, Math.max(10, contentWidth - 2))), 1, 0),
        );
      }
      if (problems.length > 2) {
        this.container.addChild(
          new Text(this.theme.fg("warning", `  ${this.copy().status.moreWarnings(problems.length - 2)}`), 1, 0),
        );
      }
    }
    this.container.addChild(
      new Text(this.theme.fg(this.statusTone, truncateToWidth(this.statusText, Math.max(10, contentWidth - 2))), 1, 0),
    );
  }

  private maxListRows(reservedRows: number): number {
    const budget = Math.floor((this.layoutRows ?? this.tui.terminal.rows) * 0.85);
    return Math.max(4, budget - reservedRows);
  }

  private rebuild(width = this.layoutWidth ?? Math.min(84, this.tui.terminal.columns)): void {
    this.layoutWidth = width;
    this.layoutRows = this.tui.terminal.rows;
    const contentWidth = Math.max(30, width - 2);
    const copy = this.copy();

    this.container.clear();
    this.activeList = undefined;

    if (this.view.kind === "main") {
      this.container.addChild(new Text(this.theme.bold(this.theme.fg("accent", copy.title)), 1, 0));
      const seatsLabel = copy.tabs.seats(this.config.seats.length);
      const settingsLabel = copy.tabs.settings;
      const tabBar = [
        this.tab === "seats"
          ? this.theme.fg("accent", `[${seatsLabel}]`)
          : this.theme.fg("dim", ` ${seatsLabel} `),
        this.tab === "settings"
          ? this.theme.fg("accent", `[${settingsLabel}]`)
          : this.theme.fg("dim", ` ${settingsLabel} `),
      ].join(" ");
      this.container.addChild(new Text(tabBar, 1, 0));
      this.container.addChild(new Text(this.theme.fg("dim", copy.hints[this.tab]), 1, 0));
      this.container.addChild(new Text("", 0, 0));

      if (this.tab === "seats") {
        this.buildSeatsList(contentWidth);
      } else {
        this.buildSettingsList(contentWidth);
      }
      this.container.addChild(new Text("", 0, 0));
      this.appendWarningsAndStatus(contentWidth);
    } else if (this.view.kind === "seat") {
      this.buildSeatDetail(this.view.index, contentWidth);
    } else if (this.view.kind === "model-picker") {
      this.buildModelPicker(contentWidth);
    } else if (this.view.kind === "input") {
      this.buildTextInput(this.view.field, this.view.index, contentWidth);
    }

    this.cachedLines = undefined;
  }

  private buildSeatsList(contentWidth: number): void {
    const copy = this.copy();
    const issues = seatIssueIndices(this.config.seats, this.registry);
    const primaryMax = Math.max(24, contentWidth - 18);

    const items: SelectItem[] = this.config.seats.map((seat, index) => {
      const nameShown = seat.name ?? PLACEHOLDER;
      const ref = `${seat.provider}/${seat.model}`;
      const prefix = `${index + 1}. ${nameShown.padEnd(8)} `;
      const warn = issues.has(index) ? " ⚠" : "";
      return {
        value: `seat:${index}`,
        label: truncateToWidth(`${prefix}${ref}`, primaryMax),
        description: `:${seat.thinking}${warn}`,
      };
    });

    if (this.config.seats.length < MAX_SEATS) {
      items.push({
        value: "add",
        label: copy.addSeat,
        description: copy.addSeatDesc(this.config.seats.length),
      });
    }

    const list = new SelectList(items, this.maxListRows(11), makeSelectTheme(this.theme), {
      minPrimaryColumnWidth: Math.min(primaryMax, 28),
      maxPrimaryColumnWidth: primaryMax,
    });
    const wantedIndex = items.findIndex((item) => item.value === this.selectedSeatItem.value);
    if (wantedIndex >= 0) list.setSelectedIndex(wantedIndex);
    this.selectedSeatItem.value = list.getSelectedItem()?.value ?? items[0]?.value ?? "add";

    this.activeList = list;
    const previewText = new Text(this.formatSeatPreview(this.selectedSeatIndex(), contentWidth), 1, 0);

    list.onSelectionChange = (item) => {
      this.selectedSeatItem.value = item.value;
      previewText.setText(this.formatSeatPreview(this.selectedSeatIndex(), contentWidth));
    };
    list.onSelect = (item) => {
      if (item.value === "add") {
        this.openModelPicker("add", undefined, "main");
        return;
      }
      const index = Number.parseInt(item.value.slice(5), 10);
      if (!Number.isNaN(index) && this.config.seats[index]) {
        this.selectedDetailId = "model";
        this.view = { kind: "seat", index };
        this.rebuild();
      }
    };
    list.onCancel = () => this.onDone({ kind: "closed", changed: this.changed });

    this.container.addChild(list);
    this.container.addChild(previewText);
  }

  private formatSeatPreview(index: number | undefined, contentWidth: number): string {
    const seat = index !== undefined ? this.config.seats[index] : undefined;
    if (!seat) return "";
    const copy = this.copy();
    const detail = seat.note
      ? `${copy.noteLabel}: ${seat.note}`
      : seat.name === PLACEHOLDER
        ? copy.placeholderHint
        : "";
    return detail ? this.theme.fg("dim", truncateToWidth(detail, Math.max(10, contentWidth - 2))) : "";
  }

  private buildSettingsList(contentWidth: number): void {
    const copy = this.copy();
    const primaryMax = Math.max(20, Math.min(36, Math.floor(contentWidth * 0.45)));
    const items: SelectItem[] = [
      {
        value: "language",
        label: copy.settings.language,
        description: copy.settings.languageValue[this.lang()],
      },
      {
        value: "reset",
        label: copy.settings.resetDefaults,
        description: this.pendingResetConfirm ? copy.settings.resetConfirm : copy.settings.resetDesc,
      },
      {
        value: "raw",
        label: copy.settings.editRaw,
        description: copy.settings.editRawDesc,
      },
    ];

    const list = new SelectList(items, items.length, makeSelectTheme(this.theme), {
      minPrimaryColumnWidth: 16,
      maxPrimaryColumnWidth: primaryMax,
    });
    const wanted = items.findIndex((item) => item.value === this.selectedSettingId);
    if (wanted >= 0) list.setSelectedIndex(wanted);

    list.onSelectionChange = (item) => {
      this.selectedSettingId = item.value;
      if (item.value !== "reset" && this.pendingResetConfirm) {
        this.pendingResetConfirm = false;
        this.rebuild(this.layoutWidth);
      }
    };
    list.onSelect = (item) => this.activateSetting(item.value);
    list.onCancel = () => this.onDone({ kind: "closed", changed: this.changed });

    this.activeList = list;
    this.container.addChild(list);
  }

  private buildSeatDetail(index: number, contentWidth: number): void {
    const seat = this.config.seats[index];
    if (!seat) {
      this.view = { kind: "main" };
      this.rebuild(this.layoutWidth);
      return;
    }
    const copy = this.copy();
    const label = seat.name === PLACEHOLDER ? `${PLACEHOLDER} (${copy.placeholderTag})` : seat.name ?? PLACEHOLDER;
    const model = this.registry.find(seat.provider, seat.model);
    const levels = model ? levelsFor(model) : [...LEVELS];

    this.container.addChild(
      new Text(this.theme.bold(this.theme.fg("accent", `${copy.title} › ${copy.seatDetailTitle(index, label)}`)), 1, 0),
    );
    this.container.addChild(new Text(this.theme.fg("dim", copy.hints.seatDetail), 1, 0));
    this.container.addChild(new Text("", 0, 0));

    const items: SelectItem[] = [
      { value: "model", label: copy.fields.model, description: `${seat.provider}/${seat.model}` },
      { value: "thinking", label: copy.fields.thinking, description: `:${seat.thinking}  (${levels.join(" / ")})` },
      { value: "name", label: copy.fields.name, description: label },
      { value: "note", label: copy.fields.note, description: seat.note || copy.emptyValue },
      {
        value: "delete",
        label: copy.fields.deleteSeat,
        description: this.config.seats.length <= 1 ? copy.status.minOneSeat : undefined,
      },
      { value: "back", label: copy.fields.back },
    ];

    const list = new SelectList(items, items.length, makeSelectTheme(this.theme), {
      minPrimaryColumnWidth: 14,
      maxPrimaryColumnWidth: 18,
    });
    const wanted = items.findIndex((item) => item.value === this.selectedDetailId);
    if (wanted >= 0) list.setSelectedIndex(wanted);

    list.onSelectionChange = (item) => {
      this.selectedDetailId = item.value;
    };
    list.onSelect = (item) => {
      this.selectedDetailId = item.value;
      if (item.value === "model") this.openModelPicker("replace", index, "seat");
      else if (item.value === "thinking") this.cycleThinkingAt(index, 1);
      else if (item.value === "name") this.openTextInput("name", index);
      else if (item.value === "note") this.openTextInput("note", index);
      else if (item.value === "delete") this.deleteSeatAt(index);
      else if (item.value === "back") {
        this.view = { kind: "main" };
        this.rebuild();
      }
    };
    list.onCancel = () => {
      this.view = { kind: "main" };
      this.rebuild();
    };

    this.activeList = list;
    this.container.addChild(list);
    this.container.addChild(new Text("", 0, 0));
    this.appendWarningsAndStatus(contentWidth);
  }

  private buildModelPicker(contentWidth: number): void {
    if (this.view.kind !== "model-picker" || !this.activeInput) return;
    const copy = this.copy();
    const title =
      this.view.mode === "add"
        ? copy.modelPickerTitle.add
        : copy.modelPickerTitle.replace(this.view.index ?? 0);

    this.container.addChild(new Text(this.theme.bold(this.theme.fg("accent", title)), 1, 0));
    this.container.addChild(new Text(this.theme.fg("dim", copy.hints.modelPicker), 1, 0));
    this.container.addChild(new Text("", 0, 0));
    this.container.addChild(this.activeInput);
    this.container.addChild(new Text("", 0, 0));

    const query = this.activeInput.getValue().trim();
    const filtered = query
      ? fuzzyFilter(this.pickerModels, query, (m) => `${m.provider}/${m.id}`)
      : this.pickerModels;

    if (filtered.length === 0) {
      this.container.addChild(new Text(this.theme.fg("warning", copy.noMatchingModels), 1, 0));
      return;
    }

    const currentSeat =
      this.view.mode === "replace" && this.view.index !== undefined
        ? this.config.seats[this.view.index]
        : undefined;
    const currentRef = currentSeat ? `${currentSeat.provider}/${currentSeat.model}` : undefined;
    const otherUsed = new Set(
      this.config.seats
        .filter((_, i) => this.view.kind === "model-picker" && (this.view.mode === "add" || i !== this.view.index))
        .map((s) => `${s.provider}/${s.model}`),
    );

    const primaryMax = Math.max(24, contentWidth - 20);
    const items: SelectItem[] = filtered.map((model) => {
      const ref = `${model.provider}/${model.id}`;
      const tags: string[] = [];
      if (ref === currentRef) tags.push(`[${copy.modelTags.current}]`);
      else if (otherUsed.has(ref)) tags.push(`[${copy.modelTags.inUse}]`);
      tags.push(`:${defaultLevel(model)}`);
      return {
        value: ref,
        label: truncateToWidth(ref, primaryMax),
        description: tags.join(" "),
      };
    });

    const list = new SelectList(items, this.maxListRows(10), makeSelectTheme(this.theme), {
      minPrimaryColumnWidth: Math.min(primaryMax, 28),
      maxPrimaryColumnWidth: primaryMax,
    });
    if (!query && currentRef) {
      const curIdx = items.findIndex((item) => item.value === currentRef);
      if (curIdx >= 0) list.setSelectedIndex(curIdx);
    }

    list.onSelect = (item) => {
      const chosen = filtered.find((m) => `${m.provider}/${m.id}` === item.value);
      if (chosen) this.applyModelChoice(chosen);
    };
    list.onCancel = () => {
      const returnTo = this.view.kind === "model-picker" ? this.view.returnTo : "main";
      const index = this.view.kind === "model-picker" ? this.view.index : undefined;
      this.activeInput = undefined;
      this.view = returnTo === "seat" && index !== undefined ? { kind: "seat", index } : { kind: "main" };
      this.rebuild();
    };

    this.activeList = list;
    this.container.addChild(list);
  }

  private buildTextInput(field: "name" | "note", index: number, contentWidth: number): void {
    if (!this.activeInput) return;
    const copy = this.copy();
    this.container.addChild(new Text(this.theme.bold(this.theme.fg("accent", copy.inputTitle[field](index))), 1, 0));
    this.container.addChild(
      new Text(this.theme.fg("dim", field === "name" ? copy.hints.inputName : copy.hints.inputNote), 1, 0),
    );
    this.container.addChild(new Text("", 0, 0));
    this.container.addChild(this.activeInput);
    if (this.inputError) {
      this.container.addChild(new Text("", 0, 0));
      this.container.addChild(
        new Text(this.theme.fg("error", truncateToWidth(`✗ ${this.inputError}`, Math.max(10, contentWidth - 2))), 1, 0),
      );
    }
  }

  handleInput(data: string): void {
    if (this.view.kind === "input") {
      if (matchesKey(data, Key.escape)) {
        const index = this.view.index;
        this.activeInput = undefined;
        this.inputError = undefined;
        this.view = { kind: "seat", index };
        this.rebuild();
        this.invalidate();
        return;
      }
      if (matchesKey(data, Key.enter)) {
        this.submitTextInput();
        this.invalidate();
        return;
      }
      this.inputError = undefined;
      this.activeInput?.handleInput(data);
      this.invalidate();
      return;
    }

    if (this.view.kind === "model-picker") {
      if (matchesKey(data, Key.escape)) {
        const { returnTo, index } = this.view;
        this.activeInput = undefined;
        this.view = returnTo === "seat" && index !== undefined ? { kind: "seat", index } : { kind: "main" };
        this.rebuild();
        this.invalidate();
        return;
      }
      if (matchesKey(data, Key.enter)) {
        const selected = this.activeList?.getSelectedItem();
        if (selected) this.activeList?.onSelect?.(selected);
        this.invalidate();
        return;
      }
      if (
        matchesKey(data, Key.up) ||
        matchesKey(data, Key.down) ||
        matchesKey(data, Key.pageUp) ||
        matchesKey(data, Key.pageDown)
      ) {
        this.activeList?.handleInput(data);
        this.invalidate();
        return;
      }
      const before = this.activeInput?.getValue() ?? "";
      this.activeInput?.handleInput(data);
      const after = this.activeInput?.getValue() ?? "";
      if (before !== after) this.rebuild(this.layoutWidth);
      this.invalidate();
      return;
    }

    if (this.view.kind === "seat") {
      if (matchesKey(data, Key.escape) || matchesKey(data, "q")) {
        this.view = { kind: "main" };
        this.rebuild();
        this.invalidate();
        return;
      }
      const selected = this.activeList?.getSelectedItem();
      if (selected?.value === "thinking") {
        if (matchesKey(data, Key.right) || matchesKey(data, Key.space) || data === " ") {
          this.cycleThinkingAt(this.view.index, 1);
          this.invalidate();
          return;
        }
        if (matchesKey(data, Key.left)) {
          this.cycleThinkingAt(this.view.index, -1);
          this.invalidate();
          return;
        }
      }
      if (matchesKey(data, Key.space) || data === " ") {
        if (selected) this.activeList?.onSelect?.(selected);
        this.invalidate();
        return;
      }
      this.activeList?.handleInput(data);
      this.invalidate();
      return;
    }

    // 主视图（main）
    if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
      this.switchTab(1);
      this.invalidate();
      return;
    }
    if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) {
      this.switchTab(-1);
      this.invalidate();
      return;
    }
    if (matchesKey(data, Key.escape) || matchesKey(data, "q")) {
      this.onDone({ kind: "closed", changed: this.changed });
      return;
    }

    if (this.tab === "seats") {
      const seatIndex = this.selectedSeatIndex();
      if ((matchesKey(data, "m") || data === "m") && seatIndex !== undefined) {
        this.openModelPicker("replace", seatIndex, "main");
        this.invalidate();
        return;
      }
      if ((matchesKey(data, Key.space) || data === " " || matchesKey(data, "t") || data === "t") && seatIndex !== undefined) {
        this.cycleThinkingAt(seatIndex, 1);
        this.invalidate();
        return;
      }
      if (matchesKey(data, "a") || data === "a") {
        if (this.config.seats.length >= MAX_SEATS) {
          this.flash(this.copy().status.maxSeats, "warning");
          this.rebuild();
        } else {
          this.openModelPicker("add", undefined, "main");
        }
        this.invalidate();
        return;
      }
      if (
        (matchesKey(data, "d") || data === "d" || matchesKey(data, Key.delete) || matchesKey(data, Key.backspace)) &&
        seatIndex !== undefined
      ) {
        this.deleteSeatAt(seatIndex);
        this.invalidate();
        return;
      }
    } else if (matchesKey(data, Key.space) || data === " ") {
      const selected = this.activeList?.getSelectedItem();
      if (selected) this.activateSetting(selected.value);
      this.invalidate();
      return;
    }

    this.activeList?.handleInput(data);
    this.invalidate();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const result = this.container.handleMouse(event);
    if (result?.handled && result.render !== false) this.invalidate();
    return result ? { handled: result.handled, render: result.render } : undefined;
  }

  render(width: number): readonly string[] {
    if (width !== this.layoutWidth || this.tui.terminal.rows !== this.layoutRows) {
      this.rebuild(width);
    }
    if (this.cachedLines) return this.cachedLines;
    this.cachedLines = this.container.render(width);
    return this.cachedLines;
  }

  invalidate(): void {
    this.cachedLines = undefined;
    this.container.invalidate();
  }
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("ai-meeting:config", {
    description: "配置多模型会议的席位与语言（打开交互式面板；raw 编辑 JSON）",
    handler: async (args, ctx) => {
      const file = configPath();
      const useRaw = args.trim() === "raw";
      const read = readConfig(file);

      // 坏配置且不是"手工修"模式：报错停下，一个字都不写
      if (read.kind === "invalid" && (!useRaw || !ctx.hasUI)) {
        report(ctx, COPY.zh.cli.invalidStopped(file, read.error), "error");
        return;
      }

      let config: Config | undefined = read.kind === "ok" ? read.config : undefined;
      if (read.kind === "missing") {
        const seats = defaultSeats(ctx.modelRegistry, ctx.model?.provider);
        if (seats.length === 0) {
          report(ctx, COPY.zh.status.noModels, "error");
          return;
        }
        config = { version: 1, seats };
        writeConfig(file, config);
        report(ctx, COPY.zh.cli.generatedDefault(file));
      }

      const lang = normalizeLanguage(config?.language);

      // 非交互模式（pi -p / json）：只保证文件存在，让模型自己读
      if (!ctx.hasUI) {
        console.log(`${COPY[lang].cli.configHeader(file)}\n${config ? describe(config) : ""}`);
        return;
      }

      if (useRaw) {
        // 坏配置就把原文交给编辑器（用户能看见自己打错在哪）
        const draft = config
          ? `${JSON.stringify(config, null, 2)}\n`
          : (read.raw ?? '{\n  "version": 1,\n  "seats": []\n}\n');
        const edited = await editRaw(ctx, draft, lang);
        if (!edited) {
          report(ctx, COPY[lang].cli.cancelled);
          return;
        }
        writeConfig(file, edited);
        const editedLang = normalizeLanguage(edited.language);
        report(ctx, `${COPY[editedLang].cli.written(file)}\n${describe(edited)}`);
        return;
      }

      let latest = config!;
      const result = await ctx.ui.custom<PanelResult>(
        (tui, theme, _kb, done) => {
          const ui = new MeetingConfigUi({
            tui,
            theme,
            registry: ctx.modelRegistry,
            preferredProvider: ctx.model?.provider,
            file,
            config: latest,
            onSave: (next) => {
              latest = next;
              writeConfig(file, next);
            },
            onDone: (res) => done(res),
          });
          return {
            capturesViewportInput: true,
            get focused() {
              return ui.focused;
            },
            set focused(value: boolean) {
              ui.focused = value;
            },
            render: (w: number) => ui.render(w),
            invalidate: () => ui.invalidate(),
            handleInput: (data: string) => {
              ui.handleInput(data);
              tui.requestRender();
            },
            handleMouse: (event: TuiMouseEvent) => {
              const res = ui.handleMouse(event);
              if (res?.handled && res.render !== false) tui.requestRender();
              return res;
            },
          };
        },
        {
          overlay: true,
          overlayOptions: {
            anchor: "center",
            width: "80%",
            minWidth: 54,
            maxHeight: "85%",
            margin: 1,
          },
        },
      );

      if (result?.kind === "raw") {
        const currentLang = normalizeLanguage(latest.language);
        const edited = await editRaw(ctx, `${JSON.stringify(latest, null, 2)}\n`, currentLang);
        if (!edited) {
          report(ctx, COPY[currentLang].cli.cancelled);
          return;
        }
        writeConfig(file, edited);
        const editedLang = normalizeLanguage(edited.language);
        report(ctx, `${COPY[editedLang].cli.written(file)}\n${describe(edited)}`);
        return;
      }

      if (result?.changed) {
        const finalLang = normalizeLanguage(latest.language);
        const problems = validate(latest, ctx.modelRegistry, finalLang);
        if (problems.length > 0) {
          report(ctx, COPY[finalLang].cli.closeWithWarnings(problems.join("\n")), "warning");
        } else {
          report(ctx, `${COPY[finalLang].cli.written(file)}\n${describe(latest)}`);
        }
      }
    },
  });
}
