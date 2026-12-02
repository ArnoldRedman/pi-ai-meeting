// 守三件不能退化的事：
//   1. 坏配置绝不能被当成“没有配置”（否则用户手写的席位/name/note 会被静默覆盖）
//   2. 任何合法 JSON 喂给校验都不许抛异常（raw 编辑器路径会直接把用户的输入喂进来）
//   3. 重配席位时 name/note 跟模型走，不跟序号走（换模型不继承旧简称和备注，回到占位名 seat）
//
//   node tests/config.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grab, grabConst, importTs, readSource } from "./extract.mjs";

const ext = readSource("../extensions/ai-meeting.ts");
const mod = await importTs(
  [
    'import { readFileSync } from "node:fs";',
    "type Config = any; type Seat = any; type ModelRegistry = any; type Model = any; type Language = 'zh' | 'en'; type SeatMetaPatch = any;",
    `const LEVELS = ${grabConst(ext, "LEVELS")};`,
    `const MAX_SEATS = ${grabConst(ext, "MAX_SEATS")};`,
    `const NAME_PATTERN = ${grabConst(ext, "NAME_PATTERN")};`,
    `const PLACEHOLDER = ${grabConst(ext, "PLACEHOLDER")};`,
    grab(ext, "normalizeLanguage"),
    grab(ext, "levelsFor"),
    grab(ext, "defaultLevel"),
    grab(ext, "validateShape"),
    grab(ext, "validate"),
    grab(ext, "readConfig"),
    grab(ext, "assembleSeats"),
    grab(ext, "replaceSeatModel"),
    grab(ext, "cycleSeatThinking"),
    grab(ext, "addSeat"),
    grab(ext, "removeSeat"),
    grab(ext, "updateSeatMeta"),
    "export { normalizeLanguage, validate, readConfig, assembleSeats, replaceSeatModel, cycleSeatThinking, addSeat, removeSeat, updateSeatMeta };",
  ].join("\n"),
);
const {
  normalizeLanguage,
  validate,
  readConfig,
  assembleSeats,
  replaceSeatModel,
  cycleSeatThinking,
  addSeat,
  removeSeat,
  updateSeatMeta,
} = mod;

// 模型都在注册表里，除非点名说不存在
const registry = { find: (provider, model) => model !== "missing-model" };
const seat = (over = {}) => ({ provider: "zhuzi", model: "m1", thinking: "medium", ...over });

// ---- 1) 合法 JSON 不许抛，且结构错误要说清 ----
const shapeCases = [
  [null, "顶层必须是一个对象"],
  [undefined, "顶层必须是一个对象"],
  [{}, "seats 必须是数组"],
  [{ seats: "x" }, "seats 必须是数组"],
  [[], "顶层必须是一个对象"],
  [{ seats: {} }, "seats 必须是数组"],
];
for (const [input, expected] of shapeCases) {
  let out;
  assert.doesNotThrow(() => {
    out = validate(input, registry);
  }, `validate(${JSON.stringify(input)}) 抛异常了`);
  assert.ok(out.includes(expected), `validate(${JSON.stringify(input)}) 应包含「${expected}」，实际 ${JSON.stringify(out)}`);
}
console.log("结构错误不再抛异常（原来 null / {} / {seats:[null]} / {seats:'x'} 全抛 TypeError）");

// 席位本身不是对象
assert.deepEqual(validate({ seats: [null] }, registry), ["第 1 席 必须是对象"]);

// ---- 2) name：会被当 workflow key，非法字符/重名都要拦 ----
const badName = validate({ seats: [seat({ name: "我的席位" })] }, registry);
assert.ok(badName.some((p) => p.includes("name")), `中文 name 应被拦，实际 ${JSON.stringify(badName)}`);
assert.ok(validate({ seats: [seat({ name: "has space" })] }, registry).some((p) => p.includes("name")), "带空格 name 应被拦");
const dupName = validate({ seats: [seat({ name: "sol" }), seat({ model: "m2", name: "sol" })] }, registry);
assert.ok(dupName.some((p) => p.includes("重名")), `重名应被拦，实际 ${JSON.stringify(dupName)}`);
assert.deepEqual(validate({ seats: [seat({ name: "sol" }), seat({ model: "m2", name: "astra" })] }, registry), []);

// ---- 3) 同一个模型出现两次不算独立视角 ----
const dupModel = validate({ seats: [seat(), seat()] }, registry);
assert.ok(dupModel.some((p) => p.includes("同一个模型")), `重复模型应被提示，实际 ${JSON.stringify(dupModel)}`);

// ---- 4) 档位与注册表 ----
assert.ok(validate({ seats: [seat({ thinking: "ultra" })] }, registry).some((p) => p.includes("档位")));
assert.ok(validate({ seats: [seat({ model: "missing-model" })] }, registry).some((p) => p.includes("注册表")));
assert.deepEqual(validate({ seats: [seat()] }, registry), [], "正常一席不该报问题");
assert.deepEqual(validate({ seats: [] }, registry), ["seats 不能为空"]);

// ---- 5) readConfig：missing / invalid / ok 三分，且坏文件不许被吞成 missing ----
const dir = mkdtempSync(join(tmpdir(), "ai-meeting-cfg-"));
const missing = join(dir, "nope.json");
assert.equal(readConfig(missing).kind, "missing", "文件不存在应为 missing");

const broken = join(dir, "broken.json");
writeFileSync(broken, '{ "version": 1, "seats": [ }', "utf8");
const brokenRead = readConfig(broken);
assert.equal(brokenRead.kind, "invalid", "坏 JSON 必须是 invalid，不能是 missing（否则会被默认配置覆盖）");
assert.ok(brokenRead.raw.includes("seats"), "invalid 要带上原文，好让编辑器里能改");
assert.ok(readFileSync(broken, "utf8").startsWith('{ "version": 1'), "readConfig 不许写文件");

const wrongShape = join(dir, "shape.json");
writeFileSync(wrongShape, '{"version":1,"seats":{"a":1}}', "utf8");
assert.equal(readConfig(wrongShape).kind, "invalid", "seats 不是数组也是 invalid");

const good = join(dir, "good.json");
writeFileSync(good, JSON.stringify({ version: 1, seats: [seat()] }), "utf8");
const goodRead = readConfig(good);
assert.equal(goodRead.kind, "ok", "正常配置应为 ok");
assert.equal(goodRead.config.seats.length, 1);

console.log("readConfig 三分正确，坏配置不会被当成没有配置");

// ---- 6) name/note 认模型不认序号：换模型回到占位名，同模型保住旧简称和备注 ----
const before = [
  { provider: "zhuzi", model: "deepseek-flash", thinking: "high", name: "astra", note: "前提敏感" },
  { provider: "zhuzi", model: "gpt-6.1-sol", thinking: "high", name: "ds", note: "推演最狠" },
];
// 同模型（哪怕挪了位置）→ 简称和备注都保住
const kept = assembleSeats([{ provider: "zhuzi", model: "gpt-6.1-sol", thinking: "high" }], before);
assert.equal(kept[0].name, "ds", "同模型应保住旧简称");
assert.equal(kept[0].note, "推演最狠", "同模型应保住旧备注");
// 换模型（沿用原序号）→ 不叫 ds、不带 ds 的备注，回到占位名等 AI 按实际模型取名
const swapped = assembleSeats([{ provider: "zhuzi", model: "gpt-6.1-sol", thinking: "high" }], [before[0]]);
assert.equal(swapped[0].name, "seat", `换模型应回到占位名，实际 ${swapped[0].name}`);
assert.equal(swapped[0].note, undefined, "换模型不该继承旧备注");
// 没旧席位（新配置）也是占位名，而且多席同叫 seat 是合法的
const fresh = assembleSeats(before.map(({ provider, model, thinking }) => ({ provider, model, thinking })), []);
assert.deepEqual(
  fresh.map((seat) => seat.name),
  ["seat", "seat"],
  "新建的席位应全是占位名",
);
assert.deepEqual(validate({ seats: fresh }, registry), [], `多个占位名不该报错：${JSON.stringify(validate({ seats: fresh }, registry))}`);
// 但手写的真实简称仍然不许重名
assert.ok(
  validate({ seats: [seat({ name: "sol" }), seat({ model: "m2", name: "seat" }), seat({ model: "m3", name: "sol" })] }, registry).some((p) =>
    p.includes("重名"),
  ),
  "占位名不影响真实简称的去重",
);
console.log("name/note 认模型不认序号，换模型回到占位名 seat，真实简称仍去重");

// ---- 7) 多语言校验与规范化 ----
assert.equal(normalizeLanguage(undefined), "zh");
assert.equal(normalizeLanguage("zh"), "zh");
assert.equal(normalizeLanguage("en"), "en");
assert.equal(normalizeLanguage("fr"), "zh");
assert.deepEqual(validate({ version: 1, language: "en", seats: [seat()] }, registry, "en"), []);
const badLang = validate({ version: 1, language: "ja", seats: [seat()] }, registry, "en");
assert.ok(badLang.some((p) => p.includes("language")), `非法 language 应被提示，实际 ${JSON.stringify(badLang)}`);
const enEmpty = validate({ seats: [] }, registry, "en");
assert.deepEqual(enEmpty, ["seats cannot be empty"]);

// ---- 8) 单席位编辑：换模型 / 切档位 / 增删 / 改名改备注 ----
const modelLowHigh = { provider: "p2", id: "m-new", thinkingLevelMap: { low: 1, high: 2 } };
const modelSame = { provider: "zhuzi", id: "deepseek-flash", thinkingLevelMap: { low: 1, high: 2 } };
const initialSeats = [
  { provider: "zhuzi", model: "deepseek-flash", thinking: "high", name: "astra", note: "前提敏感" },
  { provider: "zhuzi", model: "gpt-6.2-sol", thinking: "medium", name: "gsol", note: "保守" },
];

// 只换第 1 席模型，第 2 席必须原样不动；第 1 席回到占位名并清 note，且保留兼容档位 high
const replaced = replaceSeatModel(initialSeats, 0, modelLowHigh);
assert.equal(replaced[0].provider, "p2");
assert.equal(replaced[0].model, "m-new");
assert.equal(replaced[0].thinking, "high");
assert.equal(replaced[0].name, "seat");
assert.equal(replaced[0].note, undefined);
assert.deepEqual(replaced[1], initialSeats[1], "替换单席不应改动其他席位");

// 换模型时原档位不支持 → 自动回退到新模型默认档位
const replacedFallback = replaceSeatModel(initialSeats, 1, modelLowHigh);
assert.equal(replacedFallback[1].thinking, "high", "medium 不在 {low, high} 中时应回退到 high");

// 选回同一个模型 → 保留原 name 与 note
const replacedSame = replaceSeatModel(initialSeats, 0, modelSame);
assert.equal(replacedSame[0].name, "astra");
assert.equal(replacedSame[0].note, "前提敏感");

// 切档位：只在模型支持列表里循环，支持反向
const cycledFwd = cycleSeatThinking(initialSeats, 0, modelSame, 1);
assert.equal(cycledFwd[0].thinking, "low");
const cycledBack = cycleSeatThinking(cycledFwd, 0, modelSame, -1);
assert.equal(cycledBack[0].thinking, "high");

// 添加与删除：上限 MAX_SEATS，且至少保留 1 席
const added = addSeat(initialSeats, modelLowHigh);
assert.equal(added.length, 3);
assert.equal(added[2].name, "seat");
assert.equal(added[2].thinking, "high");
const removed = removeSeat(added, 1);
assert.equal(removed.length, 2);
assert.equal(removed[1].model, "m-new");
assert.equal(removeSeat([initialSeats[0]], 0).length, 1, "最后 1 席不许删掉");

// 编辑简称与备注：留空恢复占位名 / 清除备注
const editedMeta = updateSeatMeta(initialSeats, 0, { name: "  ", note: "  " });
assert.equal(editedMeta[0].name, "seat");
assert.equal(editedMeta[0].note, undefined);
const renamed = updateSeatMeta(initialSeats, 0, { name: " ds ", note: " 稳 " });
assert.equal(renamed[0].name, "ds");
assert.equal(renamed[0].note, "稳");

console.log("单席编辑与多语言自检通过");
console.log("config 自检通过");
